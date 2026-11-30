package socket

import (
	"context"
	"errors"
	"slices"
	"sync"
	"time"

	"messenger/ws/internal/grpcauth"
	"messenger/ws/internal/latest"
	"messenger/ws/internal/monitoring"
	"messenger/ws/internal/protocol"
)

const (
	latestMaxDataBytes  = 1 << 10
	latestMaxFrameBytes = 32 << 10
	latestMaxWindow     = protocol.MaxLatestWindowMilliseconds * time.Millisecond
)

var errInvalidWatch = errors.New("invalid watch")

type ChannelAuthorizer interface {
	AuthorizeChannels(context.Context, string, []string) (map[string]bool, error)
}

type LatestSource interface {
	RunLatest(context.Context, string, func(latest.Cursor), func(latest.Update)) error
}

type latestFeedHandle struct {
	id     uint64
	cancel context.CancelFunc
}

type latestCoordinator struct {
	server     *Server
	engine     *latest.Engine
	authorizer ChannelAuthorizer
	source     LatestSource
	namespaces map[string]bool
	tick       time.Duration
	mu         sync.Mutex
	feeds      map[string]latestFeedHandle
	wg         sync.WaitGroup
}

func newLatestCoordinator(s *Server, authorizer ChannelAuthorizer, source LatestSource) (*latestCoordinator, error) {
	cfg := s.config
	settings := latest.Config{
		Tick: positiveDuration(cfg.LatestTick, 50*time.Millisecond), MinWindow: positiveDuration(cfg.LatestMinWindow, 250*time.Millisecond),
		MaxWindow: latestMaxWindow, Lease: positiveDuration(cfg.GroupLease, 10*time.Minute),
		PerSubscriber: positiveInt(cfg.LatestPerConnection, protocol.MaxLatestChannels), PerNode: positiveInt(cfg.LatestSubscriptions, 100000),
		MaxDataBytes: latestMaxDataBytes, MaxFrameBytes: latestMaxFrameBytes,
		RetryMin: time.Second, RetryMax: 30 * time.Second, SweepInterval: time.Second,
	}
	namespaces := make(map[string]bool)
	for _, namespace := range cfg.LatestNamespaces {
		namespaces[namespace] = true
	}
	if len(namespaces) == 0 {
		namespaces["group"] = true
	}
	coordinator := &latestCoordinator{server: s, authorizer: authorizer, source: source, namespaces: namespaces, tick: settings.Tick, feeds: make(map[string]latestFeedHandle)}
	engine, err := latest.New(settings, coordinator, s.metrics)
	if err != nil {
		return nil, err
	}
	coordinator.engine = engine
	return coordinator, nil
}

func positiveDuration(value, fallback time.Duration) time.Duration {
	if value > 0 {
		return value
	}
	return fallback
}

func positiveInt(value, fallback int) int {
	if value > 0 {
		return value
	}
	return fallback
}

func (p *latestCoordinator) StartFeed(channel string, feed uint64) {
	_, room, valid := protocol.LatestChannelRoom(channel)
	if !valid {
		return
	}
	ctx, cancel := context.WithCancel(p.server.ctx)
	p.mu.Lock()
	if previous, exists := p.feeds[channel]; exists {
		previous.cancel()
	}
	p.feeds[channel] = latestFeedHandle{id: feed, cancel: cancel}
	p.wg.Add(1)
	p.mu.Unlock()
	go func() { defer p.wg.Done(); p.runFeed(ctx, channel, room, feed) }()
}

func (p *latestCoordinator) StopFeed(channel string, feed uint64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if handle, exists := p.feeds[channel]; exists && handle.id == feed {
		handle.cancel()
		delete(p.feeds, channel)
	}
}

func (p *latestCoordinator) runFeed(ctx context.Context, channel, room string, feed uint64) {
	delay := time.Second
	for ctx.Err() == nil {
		started := time.Now()
		_ = p.source.RunLatest(ctx, room, func(tail latest.Cursor) { p.engine.FeedReady(channel, feed, tail, time.Now()) }, func(update latest.Update) {
			p.engine.Publish(channel, feed, update, time.Now())
		})
		if ctx.Err() != nil {
			return
		}
		p.engine.FeedLost(channel, feed)
		if time.Since(started) > 30*time.Second {
			delay = time.Second
		}
		timer := time.NewTimer(jitteredFirstTick(delay) + delay/2)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		delay = min(delay*2, 30*time.Second)
	}
}

func (p *latestCoordinator) Authorize(request latest.AuthRequest) {
	p.wg.Add(1)
	go func() { defer p.wg.Done(); p.authorize(request) }()
}

func (p *latestCoordinator) authorize(request latest.AuthRequest) {
	ctx, cancel := context.WithTimeout(request.Subscriber.Context(), p.server.config.APITimeout)
	defer cancel()
	select {
	case p.server.groupAuthSlots <- struct{}{}:
	case <-ctx.Done():
		p.engine.CompleteAuthorization(request.ID, nil, ctx.Err(), time.Now())
		return
	}
	authorized, err := p.authorizer.AuthorizeChannels(ctx, request.Subscriber.SessionID(), request.Channels)
	<-p.server.groupAuthSlots
	if errors.Is(err, grpcauth.ErrUnauthorized) {
		err = latest.ErrDenied
	}
	p.engine.CompleteAuthorization(request.ID, authorized, err, time.Now())
}

func (p *latestCoordinator) run() {
	ticker := time.NewTicker(p.tick)
	defer ticker.Stop()
	defer func() {
		p.engine.Close()
		p.wg.Wait()
	}()
	for {
		select {
		case <-p.server.ctx.Done():
			return
		case <-ticker.C:
			p.engine.Tick(time.Now())
		}
	}
}

func (p *latestCoordinator) watch(c *Connection, f protocol.Frame) error {
	for _, channel := range f.Channels {
		if namespace, _, valid := protocol.LatestChannelRoom(channel); !valid || !p.namespaces[namespace] {
			return errInvalidWatch
		}
	}
	err := p.engine.Watch(c, time.Duration(f.Window)*time.Millisecond, slices.Clone(f.Channels), time.Now())
	switch {
	case errors.Is(err, latest.ErrInvalidWindow):
		return errInvalidWatch
	case errors.Is(err, latest.ErrLimit):
		return errRoomLimit
	case errors.Is(err, latest.ErrClosed):
		return context.Canceled
	}
	return err
}

func (c *Connection) watchLatest(base context.Context, f protocol.Frame) error {
	p := c.server.latest
	if p == nil {
		return monitoring.AtCommandStage(monitoring.LatestWatch, errors.New("latest subscriptions unavailable"))
	}
	ctx, cancel := context.WithTimeout(base, c.server.config.APITimeout)
	defer cancel()
	if err := c.allowWatch(ctx); err != nil {
		return err
	}
	if err := c.ctx.Err(); err != nil {
		return err
	}
	err := p.watch(c, f)
	if c.ctx.Err() != nil {
		p.engine.RemoveSubscriber(c)
	}
	return monitoring.AtCommandStage(monitoring.LatestWatch, err)
}

func (c *Connection) UserID() string           { return c.session.UserID }
func (c *Connection) SessionID() string        { return c.session.SessionID }
func (c *Connection) Context() context.Context { return c.ctx }

func (c *Connection) DeliverLatest(frame *protocol.EventFrame) {
	if c.offerFrame(frame) == frameOverflow {
		go c.closeSlow()
	}
}
