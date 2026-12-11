package presence

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"messenger/ws/internal/monitoring"
)

type unavailableFeedStore struct {
	*fakeStore
	mu       sync.Mutex
	attempts []time.Time
	reached  chan struct{}
	limit    int
}

func (s *unavailableFeedStore) SubscribePresence(context.Context, int) (Feed, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.attempts = append(s.attempts, time.Now())
	if len(s.attempts) == s.limit {
		close(s.reached)
	}
	return nil, errors.New("redis unavailable")
}

func TestPresenceFeedRetriesDoubleWithInjectedJitter(t *testing.T) {
	for _, c := range []struct {
		sample float64
		delays []time.Duration
	}{
		{0, []time.Duration{50 * time.Millisecond, 100 * time.Millisecond, 200 * time.Millisecond}},
		{1, []time.Duration{150 * time.Millisecond, 300 * time.Millisecond, 600 * time.Millisecond}},
	} {
		store := &unavailableFeedStore{fakeStore: newFakeStore(), reached: make(chan struct{}), limit: len(c.delays) + 1}
		ctx, cancel := context.WithCancel(context.Background())
		hub := NewHub(ctx, store, &fakeAuth{}, testConfig(), slog.New(slog.NewTextHandler(io.Discard, nil)), monitoring.New(prometheus.NewRegistry()).PresenceMetrics)
		hub.random = func() float64 { return c.sample }
		hub.mu.Lock()
		hub.bucketLocked(0)
		hub.mu.Unlock()
		select {
		case <-store.reached:
		case <-time.After(5 * time.Second):
			t.Fatalf("sample %v: feed retries stalled", c.sample)
		}
		cancel()
		hub.wg.Wait()
		store.mu.Lock()
		attempts := append([]time.Time(nil), store.attempts...)
		store.mu.Unlock()
		for i, want := range c.delays {
			got := attempts[i+1].Sub(attempts[i])
			if got < want || got > want+150*time.Millisecond {
				t.Fatalf("sample %v retry %d waited %s, want about %s", c.sample, i, got, want)
			}
		}
	}
}
