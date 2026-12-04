package fleet

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"log/slog"
	"sync"
	"time"
)

var ErrRenewing = errors.New("gateway is registering a new identity")

type Store interface {
	AdmitConnection(context.Context, string, string, int) (bool, error)
	SetConnections(context.Context, string, string, int) error
	UnindexConnections(context.Context, string, string) error
	Heartbeat(context.Context, string, time.Duration) (registered, dead bool, err error)
	ExpiredGateways(context.Context, int64) ([]string, error)
	ClaimGateway(context.Context, string) (bool, error)
	GatewayUsers(context.Context, string, uint64) ([]string, uint64, error)
	ForgetGateway(context.Context, string) error
}

type GatewayState interface {
	RemoveGateway(context.Context, string) error
	Renew()
}

type Config struct {
	ConnectionLimit int
	Heartbeat       time.Duration
	TTL             time.Duration
	Timeout         time.Duration
	RepairBudget    int
	OnHeartbeat     func(time.Time)
}

type Fleet struct {
	store         Store
	state         GatewayState
	config        Config
	logger        *slog.Logger
	wake          chan struct{}
	admissionGate sync.RWMutex
	mu            sync.Mutex
	id            string
	renewal       renewalPhase
	counts        map[string]int
	dirty         map[string]bool
	locks         map[string]*cancellableUserLock
	retired       []string
	acceptedBeat  time.Time
	repair        countRepair
}

type countRepair struct {
	requested bool
	queue     []string
	retry     []string
}

type renewalPhase uint8

const (
	renewalNone renewalPhase = iota
	renewalRegistering
)

type cancellableUserLock struct {
	held    chan struct{}
	holders int
}

func New(store Store, state GatewayState, config Config, logger *slog.Logger) *Fleet {
	return &Fleet{
		store: store, state: state, config: config, logger: logger, wake: make(chan struct{}, 1), id: newID(),
		counts: make(map[string]int), dirty: make(map[string]bool), locks: make(map[string]*cancellableUserLock),
	}
}

func newID() string {
	var raw [12]byte
	_, _ = rand.Read(raw[:])
	return hex.EncodeToString(raw[:])
}

func (f *Fleet) ID() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.id
}

func (f *Fleet) PresenceIdentity() (string, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	freshFor := f.config.TTL - min(f.config.Timeout, f.config.TTL/2)
	fresh := !f.acceptedBeat.IsZero() && time.Since(f.acceptedBeat) < freshFor
	return f.id, fresh && f.renewal == renewalNone
}

func (f *Fleet) PresenceFenced(gateway string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.id == gateway {
		f.renewal = renewalRegistering
	}
}

func (f *Fleet) requestRepair() {
	f.mu.Lock()
	f.repair.requested = true
	f.mu.Unlock()
}

func (f *Fleet) lockUser(ctx context.Context, userID string) (func(), error) {
	f.mu.Lock()
	lock := f.locks[userID]
	if lock == nil {
		lock = &cancellableUserLock{held: make(chan struct{}, 1)}
		f.locks[userID] = lock
	}
	lock.holders++
	f.mu.Unlock()
	leave := func() {
		f.mu.Lock()
		if lock.holders--; lock.holders == 0 {
			delete(f.locks, userID)
		}
		f.mu.Unlock()
	}
	select {
	case lock.held <- struct{}{}:
		return func() {
			<-lock.held
			leave()
		}, nil
	case <-ctx.Done():
		leave()
		return nil, ctx.Err()
	}
}

func (f *Fleet) Admit(ctx context.Context, userID string) (bool, error) {
	unlock, err := f.lockUser(ctx, userID)
	if err != nil {
		return false, err
	}
	defer unlock()
	f.admissionGate.RLock()
	defer f.admissionGate.RUnlock()
	f.mu.Lock()
	if f.renewal != renewalNone {
		f.mu.Unlock()
		return false, ErrRenewing
	}
	f.counts[userID]++
	id := f.id
	f.mu.Unlock()
	admitted, err := f.store.AdmitConnection(ctx, userID, id, f.config.ConnectionLimit)
	if err != nil {
		f.requestRepair()
	}
	if err != nil || !admitted {
		f.Release(userID)
	}
	return admitted, err
}

func (f *Fleet) Release(userID string) {
	f.mu.Lock()
	if f.counts[userID]--; f.counts[userID] <= 0 {
		delete(f.counts, userID)
	}
	f.dirty[userID] = true
	f.mu.Unlock()
	f.signal()
}

func (f *Fleet) signal() {
	select {
	case f.wake <- struct{}{}:
	default:
	}
}

func (f *Fleet) Run(ctx context.Context) {
	var wg sync.WaitGroup
	wg.Add(3)
	go func() { defer wg.Done(); f.writeCounts(ctx) }()
	go func() { defer wg.Done(); f.every(ctx, f.config.Heartbeat, f.heartbeat) }()
	go func() { defer wg.Done(); f.every(ctx, f.config.Heartbeat/2, f.reap) }()
	wg.Wait()
}

func (f *Fleet) every(ctx context.Context, interval time.Duration, action func(context.Context)) {
	action(ctx)
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			action(ctx)
		}
	}
}

func (f *Fleet) writeCounts(ctx context.Context) {
	retry := time.NewTicker(time.Second)
	defer retry.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-f.wake:
			f.writeDirty(ctx)
		case <-retry.C:
			f.writeDirty(ctx)
			f.repairCounts(ctx)
		}
	}
}

func (f *Fleet) writeDirty(ctx context.Context) {
	f.mu.Lock()
	users := make([]string, 0, len(f.dirty))
	for userID := range f.dirty {
		users = append(users, userID)
	}
	f.mu.Unlock()
	for _, userID := range users {
		if err := f.writeUserCount(ctx, userID); err != nil {
			f.mu.Lock()
			f.dirty[userID] = true
			f.repair.requested = true
			f.mu.Unlock()
		}
	}
}

func (f *Fleet) repairCounts(ctx context.Context) {
	f.mu.Lock()
	start := f.repair.requested && len(f.repair.queue) == 0
	if start {
		f.repair.requested = false
	} else if len(f.repair.queue) == 0 {
		f.repair.queue, f.repair.retry = f.repair.retry, nil
	}
	id := f.id
	f.mu.Unlock()
	if start {
		f.queueRepair(ctx, id)
	}
	f.mu.Lock()
	budget := min(len(f.repair.queue), f.repairBudget())
	batch := f.repair.queue[:budget:budget]
	f.repair.queue = f.repair.queue[budget:]
	id = f.id
	f.mu.Unlock()
	var failed []string
	for _, userID := range batch {
		if err := f.writeUserCount(ctx, userID); err != nil {
			failed = append(failed, userID)
		}
	}
	f.mu.Lock()
	if f.id == id {
		f.repair.retry = append(f.repair.retry, failed...)
	}
	f.mu.Unlock()
}

func (f *Fleet) repairBudget() int {
	if f.config.RepairBudget > 0 {
		return f.config.RepairBudget
	}
	return 256
}

func (f *Fleet) queueRepair(ctx context.Context, id string) {
	users := make(map[string]bool)
	for _, userID := range f.localUsers() {
		users[userID] = true
	}
	var cursor uint64
	for {
		pageCtx, cancel := context.WithTimeout(ctx, f.config.Timeout)
		page, next, err := f.store.GatewayUsers(pageCtx, id, cursor)
		cancel()
		if err != nil {
			f.requestRepair()
			break
		}
		for _, userID := range page {
			users[userID] = true
		}
		if cursor = next; cursor == 0 {
			break
		}
	}
	queue := make([]string, 0, len(users))
	for userID := range users {
		queue = append(queue, userID)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.id != id {
		return
	}
	for _, userID := range f.repair.retry {
		if !users[userID] {
			queue = append(queue, userID)
		}
	}
	f.repair.queue, f.repair.retry = queue, nil
}

func (f *Fleet) writeUserCount(ctx context.Context, userID string) error {
	unlock, err := f.lockUser(ctx, userID)
	if err != nil {
		return err
	}
	defer unlock()
	f.admissionGate.RLock()
	defer f.admissionGate.RUnlock()
	f.mu.Lock()
	id, count := f.id, f.counts[userID]
	delete(f.dirty, userID)
	f.mu.Unlock()
	err = f.write(ctx, func(ctx context.Context) error { return f.store.SetConnections(ctx, userID, id, count) })
	if err == nil && count == 0 {
		err = f.write(ctx, func(ctx context.Context) error { return f.store.UnindexConnections(ctx, userID, id) })
	}
	return err
}

func (f *Fleet) write(ctx context.Context, operation func(context.Context) error) error {
	writeCtx, cancel := context.WithTimeout(ctx, f.config.Timeout)
	defer cancel()
	return operation(writeCtx)
}

func (f *Fleet) heartbeat(ctx context.Context) {
	f.admissionGate.Lock()
	renewed := f.renewRegistrationWithAdmissionBlocked(ctx)
	f.admissionGate.Unlock()
	if renewed {
		f.state.Renew()
		f.signal()
	}
}

func (f *Fleet) renewRegistrationWithAdmissionBlocked(ctx context.Context) bool {
	f.mu.Lock()
	id, retiring := f.id, f.renewal == renewalRegistering
	f.mu.Unlock()
	if !retiring {
		registered, dead, err := f.beat(ctx, id)
		if err != nil {
			f.logger.Warn("gateway heartbeat", "error", err)
			return false
		}
		f.mu.Lock()
		retiring = dead || f.renewal == renewalRegistering
		if retiring {
			f.renewal = renewalRegistering
		} else if !registered {
			f.repair.requested = true
			f.repair.queue = nil
		}
		f.mu.Unlock()
		if !retiring {
			return !registered
		}
	}
	next := newID()
	if _, _, err := f.beat(ctx, next); err != nil {
		f.logger.Warn("register new gateway identity", "error", err)
		return false
	}
	f.logger.Warn("registered a new gateway identity", "previous", id, "gateway", next)
	f.mu.Lock()
	defer f.mu.Unlock()
	f.id = next
	f.retired = append(f.retired, id)
	f.renewal = renewalNone
	f.repair = countRepair{requested: true}
	return true
}

func (f *Fleet) beat(ctx context.Context, id string) (bool, bool, error) {
	beatCtx, cancel := context.WithTimeout(ctx, f.config.Timeout)
	defer cancel()
	sent := time.Now()
	registered, dead, err := f.store.Heartbeat(beatCtx, id, f.config.TTL)
	if err == nil && !dead {
		f.mu.Lock()
		f.acceptedBeat = sent
		f.mu.Unlock()
		if f.config.OnHeartbeat != nil {
			f.config.OnHeartbeat(time.Now())
		}
	}
	return registered, dead, err
}

func (f *Fleet) reap(ctx context.Context) {
	f.mu.Lock()
	retired := append([]string(nil), f.retired...)
	f.mu.Unlock()
	for _, gateway := range retired {
		if err := f.clean(ctx, gateway, f.localUsers()); err != nil {
			f.logger.Warn("clean retired gateway identity", "gateway", gateway, "error", err)
			continue
		}
		f.mu.Lock()
		for i, candidate := range f.retired {
			if candidate == gateway {
				f.retired = append(f.retired[:i], f.retired[i+1:]...)
				break
			}
		}
		f.mu.Unlock()
	}
	listCtx, cancel := context.WithTimeout(ctx, f.config.Timeout)
	expired, err := f.store.ExpiredGateways(listCtx, 10)
	cancel()
	if err != nil {
		return
	}
	own := f.ID()
	for _, gateway := range expired {
		if gateway == own {
			continue
		}
		if err := f.remove(ctx, gateway); err != nil {
			f.logger.Warn("remove dead gateway", "gateway", gateway, "error", err)
		}
	}
}

func (f *Fleet) remove(ctx context.Context, gateway string) error {
	claimCtx, cancel := context.WithTimeout(ctx, f.config.Timeout)
	claimed, err := f.store.ClaimGateway(claimCtx, gateway)
	cancel()
	if err != nil || !claimed {
		return err
	}
	return f.clean(ctx, gateway, nil)
}

func (f *Fleet) localUsers() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	users := make([]string, 0, len(f.counts))
	for userID := range f.counts {
		users = append(users, userID)
	}
	return users
}

func (f *Fleet) clean(ctx context.Context, gateway string, users []string) error {
	countDone := make(chan error, 1)
	go func() { countDone <- f.clearCounts(ctx, gateway, users) }()
	presenceErr := f.state.RemoveGateway(ctx, gateway)
	countErr := <-countDone
	if err := errors.Join(presenceErr, countErr); err != nil {
		return err
	}
	return f.write(ctx, func(ctx context.Context) error { return f.store.ForgetGateway(ctx, gateway) })
}

func (f *Fleet) clearCounts(ctx context.Context, gateway string, users []string) error {
	clearCountsUnderUserLocks := func(users []string) error {
		for _, userID := range users {
			unlock, err := f.lockUser(ctx, userID)
			if err != nil {
				return err
			}
			err = f.write(ctx, func(ctx context.Context) error { return f.store.SetConnections(ctx, userID, gateway, 0) })
			unlock()
			if err != nil {
				return err
			}
		}
		return nil
	}
	if err := clearCountsUnderUserLocks(users); err != nil {
		return err
	}
	var cursor uint64
	for {
		pageCtx, cancel := context.WithTimeout(ctx, f.config.Timeout)
		users, next, err := f.store.GatewayUsers(pageCtx, gateway, cursor)
		cancel()
		if err != nil {
			return err
		}
		if err := clearCountsUnderUserLocks(users); err != nil {
			return err
		}
		if cursor = next; cursor == 0 {
			return nil
		}
	}
}
