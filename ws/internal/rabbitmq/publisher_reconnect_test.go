package rabbitmq

import (
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

type manualClock struct{ nanos atomic.Int64 }

func newManualClock() *manualClock {
	clock := &manualClock{}
	clock.nanos.Store(time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC).UnixNano())
	return clock
}

func (c *manualClock) now() time.Time { return time.Unix(0, c.nanos.Load()) }

func (c *manualClock) advance(delay time.Duration) { c.nanos.Add(int64(delay)) }

func midpoint() float64 { return 0.5 }

func TestReconnectGateDefersDoublingCoolDownsUntilSuccess(t *testing.T) {
	clock := newManualClock()
	gate := newReconnectGate()
	gate.now, gate.source = clock.now, midpoint
	dialFailure := errors.New("connection refused")
	if err := gate.admit(); err != nil {
		t.Fatalf("fresh gate = %v", err)
	}
	for _, coolDown := range []time.Duration{250 * time.Millisecond, 500 * time.Millisecond, time.Second, 2 * time.Second, 4 * time.Second, 5 * time.Second, 5 * time.Second} {
		gate.failed(dialFailure)
		err := gate.admit()
		if !errors.Is(err, ErrReconnectDeferred) || !errors.Is(err, dialFailure) {
			t.Fatalf("cool-down admit = %v", err)
		}
		clock.advance(coolDown - time.Millisecond)
		if err := gate.admit(); !errors.Is(err, ErrReconnectDeferred) {
			t.Fatalf("admit before %s elapsed = %v", coolDown, err)
		}
		clock.advance(time.Millisecond)
		if err := gate.admit(); err != nil {
			t.Fatalf("admit after %s = %v", coolDown, err)
		}
	}
	gate.succeeded()
	gate.failed(dialFailure)
	clock.advance(250 * time.Millisecond)
	if err := gate.admit(); err != nil {
		t.Fatalf("cool-down did not reset after success: %v", err)
	}
}

func TestReconnectGateSpreadsCoolDowns(t *testing.T) {
	for _, c := range []struct {
		sample float64
		want   time.Duration
	}{{0, 200 * time.Millisecond}, {1, 300 * time.Millisecond}} {
		clock := newManualClock()
		gate := newReconnectGate()
		gate.now, gate.source = clock.now, func() float64 { return c.sample }
		gate.failed(errors.New("refused"))
		clock.advance(c.want - time.Millisecond)
		if err := gate.admit(); err == nil {
			t.Fatalf("sample %v admitted before %s", c.sample, c.want)
		}
		clock.advance(time.Millisecond)
		if err := gate.admit(); err != nil {
			t.Fatalf("sample %v not admitted at %s: %v", c.sample, c.want, err)
		}
	}
}
