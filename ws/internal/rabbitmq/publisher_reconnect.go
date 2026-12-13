package rabbitmq

import (
	"errors"
	"fmt"
	"sync"
	"time"

	"messenger/ws/internal/backoff"
)

var ErrReconnectDeferred = errors.New("RabbitMQ reconnect deferred after a failed dial")

var reconnectPolicy = backoff.Policy{Initial: 250 * time.Millisecond, Max: 5 * time.Second, Spread: 0.2}

type reconnectGate struct {
	mu       sync.Mutex
	policy   backoff.Policy
	source   backoff.Source
	now      func() time.Time
	failures int
	until    time.Time
	last     error
}

func newReconnectGate() *reconnectGate {
	return &reconnectGate{policy: reconnectPolicy, source: backoff.Uniform, now: time.Now}
}

func (g *reconnectGate) admit() error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if remaining := g.until.Sub(g.now()); remaining > 0 {
		return fmt.Errorf("%w for %s: %w", ErrReconnectDeferred, remaining, g.last)
	}
	return nil
}

func (g *reconnectGate) failed(err error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.until = g.now().Add(g.policy.Delay(g.failures, g.source))
	g.failures++
	g.last = err
}

func (g *reconnectGate) succeeded() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.failures, g.until, g.last = 0, time.Time{}, nil
}
