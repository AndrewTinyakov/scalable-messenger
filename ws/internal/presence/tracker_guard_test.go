package presence

import (
	"context"
	"io"
	"log/slog"
	"sync/atomic"
	"testing"
	"time"

	"messenger/ws/internal/grpcauth"
	"messenger/ws/internal/redisroom"
)

func TestTrackerHoldsWritesWhileItsGatewayRegistrationMayHaveExpired(t *testing.T) {
	store := newFakeStore()
	var registered atomic.Bool
	tracker := NewTracker(store, recorderFunc(func(context.Context, []grpcauth.LastSeen) error { return nil }), func() (string, bool) { return "gateway", registered.Load() }, nil, testConfig(), slog.New(slog.NewTextHandler(io.Discard, nil)))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go tracker.Run(ctx)
	tracker.SetActive(user(1), true)
	time.Sleep(100 * time.Millisecond)
	if got := writeCount(store); got != 0 {
		t.Fatalf("writes without a current registration = %d, want 0", got)
	}
	registered.Store(true)
	waitWrites(t, store, 1)
	store.mu.Lock()
	defer store.mu.Unlock()
	if !store.writes[0][user(1)] {
		t.Fatal("held online write was not delivered after the heartbeat recovered")
	}
}

func TestPresenceLeaseOutlivesTheActiveRefresh(t *testing.T) {
	if refresh := DefaultConfig().LastSeenActive; 2*refresh >= redisroom.PresenceLease {
		t.Fatalf("refresh %v leaves too little margin before the %v contribution lease", refresh, redisroom.PresenceLease)
	}
}

func TestTrackerReportsAFencedIdentityOncePerBatch(t *testing.T) {
	store := newFakeStore()
	store.writeErr = redisroom.ErrPresenceFenced
	var reports []string
	tracker := NewTracker(store, recorderFunc(func(context.Context, []grpcauth.LastSeen) error { return nil }), func() (string, bool) { return "gateway", true }, func(gateway string) { reports = append(reports, gateway) }, testConfig(), slog.New(slog.NewTextHandler(io.Discard, nil)))
	tracker.SetActive(user(1), true)
	tracker.SetActive(user(2), true)
	tracker.writePending(t.Context())
	if len(reports) != 1 || reports[0] != "gateway" {
		t.Fatalf("reports = %v, want one notice for gateway", reports)
	}
}
