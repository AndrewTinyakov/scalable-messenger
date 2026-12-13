package presence

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"messenger/ws/internal/grpcauth"
	"messenger/ws/internal/monitoring"
	"messenger/ws/internal/protocol"
)

type sessionWatcher struct {
	*fakeWatcher
	session string
}

func (w *sessionWatcher) PresenceSession() string { return w.session }

func TestVisibilitySharesOnlyConcurrentChecksInTheSameSession(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		release := make(chan struct{})
		auth := &fakeAuth{visibilityReplyHold: release}
		hub := startHub(t, newFakeStore(), auth, testConfig())
		releaseReply := sync.OnceFunc(func() { close(release) })
		t.Cleanup(releaseReply)
		alice, bob := user(1), user(2)
		first, second := newFakeWatcher(), newFakeWatcher()
		other := &sessionWatcher{fakeWatcher: newFakeWatcher(), session: "other"}
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		firstResult, secondResult := make(chan error, 1), make(chan error, 1)
		go func() { firstResult <- hub.Watch(ctx, first, []string{alice, bob}, nil, false) }()
		synctest.Wait()
		go func() { secondResult <- hub.Watch(t.Context(), second, []string{bob, alice}, nil, false) }()
		synctest.Wait()
		deny(auth, alice, bob)
		if err := hub.Watch(t.Context(), other, []string{alice, bob}, nil, false); err != nil {
			t.Fatal(err)
		}
		if event := other.next(t); len(event.Unavailable) != 2 {
			t.Fatalf("another session got the first session's grants: %+v", event)
		}
		cancel()
		if err := <-firstResult; !errors.Is(err, context.Canceled) {
			t.Fatalf("canceled watch returned %v", err)
		}
		releaseReply()
		if err := <-secondResult; err != nil {
			t.Fatal(err)
		}
		if event := second.next(t); len(event.Statuses) != 2 {
			t.Fatalf("shared visibility watch did not finish: %+v", event)
		}
		fresh := newFakeWatcher()
		if err := hub.Watch(t.Context(), fresh, []string{alice, bob}, nil, false); err != nil {
			t.Fatal(err)
		}
		if event := fresh.next(t); len(event.Unavailable) != 2 {
			t.Fatalf("completed visibility result was reused: %+v", event)
		}
		auth.mu.Lock()
		defer auth.mu.Unlock()
		if len(auth.calls) != 3 {
			t.Fatalf("visibility RPCs = %d, want 3 for 4 watches", len(auth.calls))
		}
	})
}

func TestAuthorizationPoolCancelsAbandonedWorkAndJoinsOnClose(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		pool := newAuthorizationPool[bool](t.Context(), time.Minute, 0, 1, monitoring.New(prometheus.NewRegistry()).PresenceMetrics, monitoring.PresenceVisibilityCheck)
		defer pool.close()
		key := authorizationKey{session: "session"}
		canceled := make(chan error, 2)
		fetch := func(ctx context.Context, _ []string) (map[string]bool, error) {
			<-ctx.Done()
			canceled <- ctx.Err()
			return nil, ctx.Err()
		}
		ctx, cancel := context.WithCancel(t.Context())
		result := make(chan error, 2)
		go func() { _, err := pool.call(ctx, key, fetch); result <- err }()
		synctest.Wait()
		cancel()
		if err := <-result; !errors.Is(err, context.Canceled) {
			t.Fatalf("abandoned request returned %v", err)
		}
		if err := <-canceled; !errors.Is(err, context.Canceled) {
			t.Fatalf("abandoned RPC returned %v", err)
		}
		go func() { _, err := pool.call(t.Context(), key, fetch); result <- err }()
		synctest.Wait()
		pool.close()
		select {
		case err := <-canceled:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("RPC returned %v on shutdown", err)
			}
		default:
			t.Fatal("shutdown returned before the RPC finished")
		}
		if err := <-result; !errors.Is(err, context.Canceled) {
			t.Fatalf("watch returned %v on shutdown", err)
		}
	})
}

func TestRosterWatchAfterRevocationStartsAFreshCheck(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		release := make(chan struct{})
		alice, bob := user(1), user(2)
		auth := &fakeAuth{members: map[string][]string{"group": {alice, bob}}, rosterReplyHold: release}
		hub := startHub(t, newFakeStore(), auth, testConfig())
		releaseReply := sync.OnceFunc(func() { close(release) })
		t.Cleanup(releaseReply)
		first, second := newFakeWatcher(), newFakeWatcher()
		finished := make(chan error, 1)
		go func() { finished <- hub.WatchOnlineCount(t.Context(), first, "group") }()
		time.Sleep(rosterBatchWindow)
		synctest.Wait()
		auth.mu.Lock()
		auth.members["group"] = []string{bob}
		auth.mu.Unlock()
		hub.revoke([]string{alice})
		if err := hub.WatchOnlineCount(t.Context(), second, "group"); err != nil {
			t.Fatal(err)
		}
		if event := second.next(t); event.Members != 1 {
			t.Fatalf("new watch used pre-revocation roster: %+v", event)
		}
		releaseReply()
		if err := <-finished; err != nil {
			t.Fatal(err)
		}
		if event := first.next(t); event.Members != 1 {
			t.Fatalf("refreshed watch used pre-revocation roster: %+v", event)
		}
	})
}

func TestOnlineRosterCallsInAnEightWorkerBurst(t *testing.T) {
	const workers, waves, chats, members = 8, 64, 8, 50
	for _, profile := range []struct {
		name    string
		batched bool
		perChat int
		want    int
	}{
		{"same chat unbatched", false, workers, workers * waves},
		{"same chat batched", true, workers, waves},
		{"mixed chats unbatched", false, 3, workers * waves},
		{"mixed chats batched", true, 3, 3 * waves},
	} {
		t.Run(profile.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				auth := &fakeAuth{members: make(map[string][]string)}
				for chat := range chats {
					id := user(1000 + chat)
					for i := range members {
						auth.members[id] = append(auth.members[id], user(chat*members+i))
					}
				}
				hub := startHub(t, newFakeStore(), auth, testConfig())
				if !profile.batched {
					hub.rosterChecks.window = 0
					hub.rosterChecks.batchSize = 1
				}
				for wave := range waves {
					results := make(chan error, workers)
					watchers := make([]*sessionWatcher, workers)
					for i := range workers {
						chat := user(1000 + (wave+i/profile.perChat)%chats)
						w := &sessionWatcher{fakeWatcher: newFakeWatcher(), session: fmt.Sprintf("%064d", wave*workers+i)}
						watchers[i] = w
						go func() { results <- hub.WatchOnlineCount(t.Context(), w, chat) }()
					}
					for _, w := range watchers {
						if err := <-results; err != nil {
							t.Fatal(err)
						}
						if event := w.next(t); event.Type != protocol.EventOnlineCount || event.Members != members || event.Online != 0 {
							t.Fatalf("watch got %+v", event)
						}
						hub.Remove(w)
					}
				}
				auth.mu.Lock()
				defer auth.mu.Unlock()
				t.Logf("%d roster authorizer calls for %d watches", auth.rosterCalls, workers*waves)
				if auth.rosterCalls != profile.want {
					t.Fatalf("want %d roster authorizer calls for %s", profile.want, profile.name)
				}
			})
		})
	}
}

type restrictedRosterAuth struct {
	fakeAuth
	legacy          bool
	legacyCalls     chan string
	legacyReplyHold <-chan struct{}
	stalled         string
}

func (a *restrictedRosterAuth) OnlineCountMembers(ctx context.Context, session, chatID string, limit int) (int, []string, error) {
	if session == a.stalled {
		<-ctx.Done()
		return 0, nil, ctx.Err()
	}
	if a.legacyCalls != nil {
		a.legacyCalls <- session
		select {
		case <-a.legacyReplyHold:
		case <-ctx.Done():
			return 0, nil, ctx.Err()
		}
	}
	if session == "denied" {
		return 0, nil, grpcauth.ErrUnauthorized
	}
	return a.fakeAuth.OnlineCountMembers(ctx, session, chatID, limit)
}

func (a *restrictedRosterAuth) BatchOnlineCountMembers(ctx context.Context, sessions []string, chatID string, limit int) (map[string]grpcauth.OnlineCountRoster, error) {
	if a.legacy {
		return nil, grpcauth.ErrOnlineCountBatchUnsupported
	}
	results, err := a.fakeAuth.BatchOnlineCountMembers(ctx, sessions, chatID, limit)
	delete(results, "denied")
	return results, err
}

func TestOnlineRosterChecksEachViewer(t *testing.T) {
	for _, profile := range []struct {
		name   string
		legacy bool
	}{{"batch", false}, {"legacy fallback", true}} {
		t.Run(profile.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				auth := &restrictedRosterAuth{fakeAuth: fakeAuth{members: map[string][]string{"group": {user(1)}}}, legacy: profile.legacy}
				hub := startHub(t, newFakeStore(), auth, testConfig())
				allowed := newFakeWatcher()
				denied := &sessionWatcher{fakeWatcher: newFakeWatcher(), session: "denied"}
				finished := make(chan error, 1)
				go func() { finished <- hub.WatchOnlineCount(t.Context(), allowed, "group") }()
				synctest.Wait()
				if err := hub.WatchOnlineCount(t.Context(), denied, "group"); !errors.Is(err, grpcauth.ErrUnauthorized) {
					t.Fatalf("denied session got %v", err)
				}
				if err := <-finished; err != nil {
					t.Fatal(err)
				}
				if event := allowed.next(t); event.Members != 1 {
					t.Fatalf("authorized session got %+v", event)
				}
				denied.quiet(t)
			})
		})
	}
}

func TestLegacyOnlineRosterDeliversFinishedLookupsWhenAnotherSessionTimesOut(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		auth := &restrictedRosterAuth{
			fakeAuth: fakeAuth{members: map[string][]string{"group": {user(1)}}},
			legacy:   true,
			stalled:  "stalled",
		}
		hub := startHub(t, newFakeStore(), auth, testConfig())
		allowed := newFakeWatcher()
		stalled := &sessionWatcher{fakeWatcher: newFakeWatcher(), session: "stalled"}
		allowedDone := make(chan error, 1)
		stalledDone := make(chan error, 1)
		go func() { allowedDone <- hub.WatchOnlineCount(t.Context(), allowed, "group") }()
		go func() { stalledDone <- hub.WatchOnlineCount(t.Context(), stalled, "group") }()

		if err := <-allowedDone; err != nil {
			t.Fatalf("finished session got %v", err)
		}
		if event := allowed.next(t); event.Members != 1 {
			t.Fatalf("finished session got %+v", event)
		}
		if err := <-stalledDone; !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("stalled session got %v, want deadline exceeded", err)
		}
	})
}

func TestLegacyOnlineRosterCoalescesWithinAuthorizationCapacity(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		release := make(chan struct{})
		releaseReplies := sync.OnceFunc(func() { close(release) })
		auth := &restrictedRosterAuth{
			fakeAuth:        fakeAuth{members: map[string][]string{"group": {user(1)}}},
			legacy:          true,
			legacyCalls:     make(chan string, maxPresenceAuthorizationItems+3),
			legacyReplyHold: release,
		}
		hub := startHub(t, newFakeStore(), auth, testConfig())
		defer releaseReplies()

		sessions := []string{"allowed", "allowed", "denied"}
		for i := range maxPresenceAuthorizationItems - 2 {
			sessions = append(sessions, fmt.Sprintf("session-%d", i))
		}
		results := make(chan error, len(sessions)+1)
		watch := func(session string, results chan<- error) {
			w := &sessionWatcher{fakeWatcher: newFakeWatcher(), session: session}
			results <- hub.WatchOnlineCount(t.Context(), w, "group")
		}
		for _, session := range sessions {
			go watch(session, results)
		}
		time.Sleep(rosterBatchWindow)
		synctest.Wait()
		go watch("allowed", results)
		overflow := make(chan error, 1)
		go watch("overflow", overflow)
		synctest.Wait()

		select {
		case err := <-overflow:
			if !errors.Is(err, errPresenceAuthorizationCapacity) {
				t.Errorf("overflow watch returned %v, want capacity error", err)
			}
		default:
			t.Error("pool admitted a new session while legacy roster calls were in flight")
		}
		if got := len(auth.legacyCalls); got != maxPresenceAuthorizationItems {
			t.Errorf("in-flight legacy calls = %d, want %d", got, maxPresenceAuthorizationItems)
		}
		calls := make(map[string]int)
		for len(auth.legacyCalls) > 0 {
			calls[<-auth.legacyCalls]++
		}
		for session, count := range calls {
			if count != 1 {
				t.Errorf("legacy calls for %q = %d, want 1", session, count)
			}
		}

		releaseReplies()
		denials := 0
		for range len(sessions) + 1 {
			switch err := <-results; {
			case errors.Is(err, grpcauth.ErrUnauthorized):
				denials++
			case err != nil:
				t.Errorf("watch returned %v", err)
			}
		}
		if denials != 1 {
			t.Errorf("denied watches = %d, want 1", denials)
		}
	})
}
