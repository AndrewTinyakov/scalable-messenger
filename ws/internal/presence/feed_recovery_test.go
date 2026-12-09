package presence

import (
	"context"
	"errors"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"messenger/ws/internal/redisroom"
	"messenger/ws/internal/roomname"
)

type heldSnapshotStore struct {
	*fakeStore
	held    chan struct{}
	entered chan struct{}
}

func (s *heldSnapshotStore) PresenceSnapshot(ctx context.Context, ids []string) (map[string]redisroom.PresenceState, map[int]int64, error) {
	states, sequences, err := s.fakeStore.PresenceSnapshot(ctx, ids)
	s.fakeStore.mu.Lock()
	held := s.held
	s.held = nil
	s.fakeStore.mu.Unlock()
	if held != nil {
		close(s.entered)
		<-held
	}
	return states, sequences, err
}

func watchedBucket(t *testing.T, hub *Hub, userID string) *bucket {
	t.Helper()
	hub.mu.Lock()
	defer hub.mu.Unlock()
	b := hub.buckets[roomname.PresenceBucketOf(userID)]
	if b == nil {
		t.Fatal("bucket is not subscribed")
	}
	return b
}

func subjectState(hub *Hub, userID string) (redisroom.PresenceState, bool) {
	hub.mu.Lock()
	defer hub.mu.Unlock()
	s := hub.subjects[userID]
	return s.state, s.known
}

func TestSnapshotFromALostFeedGenerationCannotOverwriteTheRecoveredState(t *testing.T) {
	base := newFakeStore()
	alice := user(1)
	base.states[alice] = redisroom.PresenceState{Online: true, Version: 9}
	store := &heldSnapshotStore{fakeStore: base}
	hub := startHub(t, store, &fakeAuth{}, testConfig())
	bob := newFakeWatcher()
	if err := hub.Watch(context.Background(), bob, []string{alice}, nil, false); err != nil {
		t.Fatal(err)
	}
	bob.next(t)
	b := watchedBucket(t, hub, alice)
	base.mu.Lock()
	store.held, store.entered = make(chan struct{}), make(chan struct{})
	held := store.held
	base.mu.Unlock()
	obsolete := make(chan error, 1)
	go func() { obsolete <- hub.loadSnapshots(context.Background(), []string{alice}) }()
	<-store.entered
	hub.loseBucket(b)
	if _, known := subjectState(hub, alice); known {
		t.Fatal("a lost feed kept the subject's observation current")
	}
	base.mu.Lock()
	base.states[alice] = redisroom.PresenceState{Online: false, Version: 2, LastSeen: 1}
	base.mu.Unlock()
	hub.markBucketLive(b)
	hub.reloadBucketSnapshot(context.Background(), b)
	close(held)
	if err := <-obsolete; err != nil {
		t.Fatal(err)
	}
	state, known := subjectState(hub, alice)
	if !known || state.Online || state.Version != 2 {
		t.Fatalf("state = %+v known=%v, want the rolled-back offline state from the current generation", state, known)
	}
}

func TestWatchWaitsForTheCurrentFeedGenerationAfterLoss(t *testing.T) {
	store := newFakeStore()
	alice := user(1)
	carol := ""
	for i := 2; carol == ""; i++ {
		if roomname.PresenceBucketOf(user(i)) == roomname.PresenceBucketOf(alice) {
			carol = user(i)
		}
	}
	hub := startHub(t, store, &fakeAuth{}, testConfig())
	bob := newFakeWatcher()
	if err := hub.Watch(context.Background(), bob, []string{alice}, nil, false); err != nil {
		t.Fatal(err)
	}
	bob.next(t)
	hub.loseBucket(watchedBucket(t, hub, alice))
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	if err := hub.Watch(ctx, bob, []string{carol}, nil, false); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("watch on a lost feed = %v, want a wait for the recovered feed", err)
	}
}

func TestSweepSkipsARecoveringBucketWithoutBlockingDelivery(t *testing.T) {
	store := newFakeStore()
	alice := user(1)
	hub := startHub(t, store, &fakeAuth{}, testConfig())
	bob := newFakeWatcher()
	if err := hub.Watch(context.Background(), bob, []string{alice}, nil, false); err != nil {
		t.Fatal(err)
	}
	bob.next(t)
	hub.loseBucket(watchedBucket(t, hub, alice))
	store.mu.Lock()
	snapshots := store.snapshots
	store.mu.Unlock()
	started := time.Now()
	hub.sweep(time.Now())
	if elapsed := time.Since(started); elapsed > 100*time.Millisecond {
		t.Fatalf("sweep waited %v on a recovering bucket", elapsed)
	}
	time.Sleep(50 * time.Millisecond)
	store.mu.Lock()
	defer store.mu.Unlock()
	if store.snapshots != snapshots {
		t.Fatalf("snapshots = %d, want no load while the bucket recovers", store.snapshots-snapshots)
	}
}

func TestBackgroundRenewalsShareTheGatewayLimit(t *testing.T) {
	store := newFakeStore()
	auth := &fakeAuth{}
	config := testConfig()
	config.Background = 1
	hub := startHub(t, store, auth, config)
	bob, carol := newFakeWatcher(), newFakeWatcher()
	for _, w := range []*fakeWatcher{bob, carol} {
		if err := hub.Watch(context.Background(), w, []string{user(1)}, nil, false); err != nil {
			t.Fatal(err)
		}
		w.next(t)
	}
	release := make(chan struct{})
	var released sync.Once
	releaseHeld := func() { released.Do(func() { close(release) }) }
	t.Cleanup(releaseHeld)
	auth.mu.Lock()
	auth.visibilityReplyHold = release
	before := len(auth.calls)
	auth.mu.Unlock()
	started := func() int {
		auth.mu.Lock()
		defer auth.mu.Unlock()
		return len(auth.calls) - before
	}
	hub.Revalidate(bob)
	hub.Revalidate(carol)
	time.Sleep(100 * time.Millisecond)
	if inFlight := started(); inFlight != 1 {
		t.Fatalf("background authorizations started = %d, want 1 within the limit", inFlight)
	}
	releaseHeld()
	deadline := time.Now().Add(2 * time.Second)
	for started() < 2 {
		if time.Now().After(deadline) {
			t.Fatal("the queued renewal never ran after the slot was released")
		}
		time.Sleep(time.Millisecond)
	}
}

func TestCountWaitingForAFeedLeavesTheBackgroundSlotFree(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		bad, healthy := user(1), user(2)
		auth := &fakeAuth{members: map[string][]string{"group": {bad}}}
		config := testConfig()
		config.Background = 1
		hub := startHub(t, newFakeStore(), auth, config)
		bob, carol := newFakeWatcher(), newFakeWatcher()
		if err := hub.WatchOnlineCount(t.Context(), bob, "group"); err != nil {
			t.Fatal(err)
		}
		bob.next(t)
		if err := hub.Watch(t.Context(), carol, []string{healthy}, nil, false); err != nil {
			t.Fatal(err)
		}
		carol.next(t)
		hub.loseBucket(watchedBucket(t, hub, bad))
		hub.Revalidate(bob)
		time.Sleep(rosterBatchWindow)
		synctest.Wait()
		hub.Revalidate(carol)
		synctest.Wait()
		auth.mu.Lock()
		calls, rosters := len(auth.calls), auth.rosterCalls
		auth.mu.Unlock()
		if rosters != 2 || calls != 2 {
			t.Fatalf("roster calls=%d, healthy visibility calls=%d, want 2 of each while the other feed is down", rosters, calls)
		}
	})
}

func TestSnapshotSkipsAFeedThatWentDownBeforeTheRead(t *testing.T) {
	store := newFakeStore()
	alice := user(1)
	hub := startHub(t, store, &fakeAuth{}, testConfig())
	bob := newFakeWatcher()
	if err := hub.Watch(t.Context(), bob, []string{alice}, nil, false); err != nil {
		t.Fatal(err)
	}
	bob.next(t)
	hub.loseBucket(watchedBucket(t, hub, alice))
	store.mu.Lock()
	before := store.snapshots
	store.mu.Unlock()
	if err := hub.loadSnapshots(t.Context(), []string{alice}); err != nil {
		t.Fatal(err)
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	if store.snapshots != before {
		t.Fatalf("started %d snapshot reads for a down feed", store.snapshots-before)
	}
}

func TestQueuedCountRefreshGetsItsOwnRosterDeadline(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		auth := &fakeAuth{members: map[string][]string{"group": {user(1)}}}
		config := testConfig()
		config.Background = 1
		config.Timeout = 100 * time.Millisecond
		hub := startHub(t, newFakeStore(), auth, config)
		bob := newFakeWatcher()
		if err := hub.WatchOnlineCount(t.Context(), bob, "group"); err != nil {
			t.Fatal(err)
		}
		bob.next(t)
		if err := hub.acquireBackground(t.Context()); err != nil {
			t.Fatal(err)
		}
		hub.Revalidate(bob)
		synctest.Wait()
		time.Sleep(2 * config.Timeout)
		synctest.Wait()
		hub.releaseBackground()
		time.Sleep(rosterBatchWindow)
		synctest.Wait()
		auth.mu.Lock()
		calls := auth.rosterCalls
		auth.mu.Unlock()
		if calls != 2 {
			t.Fatalf("roster calls = %d, want initial watch and queued refresh", calls)
		}
	})
}
