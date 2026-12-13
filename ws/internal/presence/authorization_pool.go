package presence

import (
	"context"
	"errors"
	"sync"
	"time"

	"messenger/ws/internal/monitoring"
)

const (
	maxPresenceAuthorizationItems = 256
	maxPresenceAuthorizationBytes = 2 << 20
)

var errPresenceAuthorizationCapacity = errors.New("presence authorization capacity exhausted")

type authorizationScope struct {
	key        string
	epoch      uint64
	background bool
}

type authorizationKey struct {
	authorizationScope
	session string
}

type authorizationFetch[T any] func(ctx context.Context, sessions []string) (map[string]T, error)

type authorizationBatch[T any] struct {
	scope        authorizationScope
	ctx          context.Context
	cancel       context.CancelFunc
	ready        chan struct{}
	done         chan struct{}
	collectUntil time.Time
	sessions     map[string]int
	waiters      int
	bytes        int
	results      map[string]T
	err          error
}

type authorizationPool[T any] struct {
	ctx       context.Context
	cancel    context.CancelFunc
	timeout   time.Duration
	window    time.Duration
	batchSize int
	metrics   *monitoring.PresenceMetrics
	operation monitoring.PresenceAuthorizationOperation
	mu        sync.Mutex
	wg        sync.WaitGroup
	open      map[authorizationScope]*authorizationBatch[T]
	active    map[authorizationKey]*authorizationBatch[T]
	items     int
	bytes     int
}

func newAuthorizationPool[T any](ctx context.Context, timeout, window time.Duration, batchSize int, metrics *monitoring.PresenceMetrics, operation monitoring.PresenceAuthorizationOperation) *authorizationPool[T] {
	ctx, cancel := context.WithCancel(ctx)
	return &authorizationPool[T]{
		ctx: ctx, cancel: cancel, timeout: timeout, window: window, batchSize: batchSize, metrics: metrics, operation: operation,
		open: make(map[authorizationScope]*authorizationBatch[T]), active: make(map[authorizationKey]*authorizationBatch[T]),
	}
}

func (p *authorizationPool[T]) call(ctx context.Context, key authorizationKey, fetch authorizationFetch[T]) (T, error) {
	var zero T
	batch, err := p.join(ctx, key, fetch)
	if err != nil {
		return zero, err
	}
	defer p.leave(key, batch)
	select {
	case <-ctx.Done():
		return zero, ctx.Err()
	case <-batch.done:
		if err := ctx.Err(); err != nil {
			return zero, err
		}
		return batch.results[key.session], batch.err
	}
}

func (p *authorizationPool[T]) join(ctx context.Context, key authorizationKey, fetch authorizationFetch[T]) (*authorizationBatch[T], error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := p.ctx.Err(); err != nil {
		return nil, err
	}
	if batch := p.activeLocked(key); batch != nil {
		batch.sessions[key.session]++
		batch.waiters++
		p.metrics.RecordPresenceAuthorization(p.operation, monitoring.PresenceAuthorizationCoalesced)
		return batch, nil
	}
	batch := p.collectingLocked(key.authorizationScope)
	bytes := len(key.key) + len(key.session)
	reserved := batch != nil && batch.includesLocked(key.session)
	if !reserved && !p.fitsLocked(bytes) {
		return nil, errPresenceAuthorizationCapacity
	}
	result := monitoring.PresenceAuthorizationHit
	if batch == nil {
		result = monitoring.PresenceAuthorizationMiss
		batch = p.startLocked(key.authorizationScope, fetch)
	}
	if !reserved {
		p.items++
		p.bytes += bytes
		batch.bytes += bytes
	}
	p.active[key] = batch
	batch.sessions[key.session]++
	batch.waiters++
	if len(batch.sessions) == p.batchSize {
		delete(p.open, key.authorizationScope)
		close(batch.ready)
	}
	p.metrics.RecordPresenceAuthorization(p.operation, result)
	return batch, nil
}

func (p *authorizationPool[T]) activeLocked(key authorizationKey) *authorizationBatch[T] {
	if batch := p.active[key]; batch != nil && batch.ctx.Err() == nil {
		return batch
	}
	return nil
}

func (p *authorizationPool[T]) collectingLocked(scope authorizationScope) *authorizationBatch[T] {
	batch := p.open[scope]
	if batch == nil || batch.ctx.Err() != nil || !time.Now().Before(batch.collectUntil) {
		return nil
	}
	return batch
}

func (p *authorizationPool[T]) fitsLocked(bytes int) bool {
	return p.items < maxPresenceAuthorizationItems && bytes <= maxPresenceAuthorizationBytes-p.bytes
}

func (p *authorizationPool[T]) startLocked(scope authorizationScope, fetch authorizationFetch[T]) *authorizationBatch[T] {
	dependencyCtx, cancel := context.WithTimeout(p.ctx, p.timeout)
	batch := &authorizationBatch[T]{
		scope: scope, ctx: dependencyCtx, cancel: cancel,
		ready: make(chan struct{}), done: make(chan struct{}), sessions: make(map[string]int), collectUntil: time.Now().Add(p.window),
	}
	p.open[scope] = batch
	p.wg.Go(func() { p.run(batch, fetch) })
	return batch
}

func (p *authorizationPool[T]) leave(key authorizationKey, batch *authorizationBatch[T]) {
	p.mu.Lock()
	defer p.mu.Unlock()
	batch.sessions[key.session]--
	batch.waiters--
	if batch.sessions[key.session] == 0 && p.active[key] == batch {
		delete(p.active, key)
	}
	if batch.waiters == 0 {
		batch.cancel()
	}
}

func (p *authorizationPool[T]) run(batch *authorizationBatch[T], fetch authorizationFetch[T]) {
	defer batch.cancel()
	p.awaitCollection(batch)
	batch.load(p.closeCollection(batch), fetch)
	p.release(batch)
}

func (p *authorizationPool[T]) awaitCollection(batch *authorizationBatch[T]) {
	if p.window <= 0 {
		return
	}
	timer := time.NewTimer(time.Until(batch.collectUntil))
	select {
	case <-timer.C:
	case <-batch.ready:
	case <-batch.ctx.Done():
	}
	timer.Stop()
}

func (p *authorizationPool[T]) closeCollection(batch *authorizationBatch[T]) []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.open[batch.scope] == batch {
		delete(p.open, batch.scope)
	}
	sessions := make([]string, 0, len(batch.sessions))
	for session, waiters := range batch.sessions {
		if waiters > 0 {
			sessions = append(sessions, session)
		}
	}
	return sessions
}

func (p *authorizationPool[T]) release(batch *authorizationBatch[T]) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for session := range batch.sessions {
		key := authorizationKey{authorizationScope: batch.scope, session: session}
		if p.active[key] == batch {
			delete(p.active, key)
		}
	}
	p.items -= len(batch.sessions)
	p.bytes -= batch.bytes
	close(batch.done)
}

func (b *authorizationBatch[T]) includesLocked(session string) bool {
	_, ok := b.sessions[session]
	return ok
}

func (b *authorizationBatch[T]) load(sessions []string, fetch authorizationFetch[T]) {
	if b.err = b.ctx.Err(); b.err == nil {
		b.results, b.err = fetch(b.ctx, sessions)
	}
	if b.err == nil && b.results == nil {
		b.err = b.ctx.Err()
	}
}

func (p *authorizationPool[T]) close() {
	p.mu.Lock()
	p.cancel()
	p.mu.Unlock()
	p.wg.Wait()
}
