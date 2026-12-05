package fleet

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

type fakeStore struct {
	mu        sync.Mutex
	counts    map[string]map[string]int
	users     map[string]map[string]bool
	gateways  map[string]time.Time
	dead      map[string]bool
	claimed   map[string]bool
	admitErr  error
	writeErrs int
}

func newFakeStore() *fakeStore {
	return &fakeStore{counts: make(map[string]map[string]int), users: make(map[string]map[string]bool), gateways: make(map[string]time.Time), dead: make(map[string]bool), claimed: make(map[string]bool)}
}

func (s *fakeStore) total(userID string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	total := 0
	for _, count := range s.counts[userID] {
		total += count
	}
	return total
}

func (s *fakeStore) AdmitConnection(_ context.Context, userID, gateway string, limit int) (bool, error) {
	if s.admitErr != nil {
		return false, s.admitErr
	}
	if s.total(userID) >= limit {
		return false, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.counts[userID] == nil {
		s.counts[userID] = make(map[string]int)
	}
	s.counts[userID][gateway]++
	if s.users[gateway] == nil {
		s.users[gateway] = make(map[string]bool)
	}
	s.users[gateway][userID] = true
	return true, nil
}

func (s *fakeStore) ReleaseConnections(_ context.Context, userID, gateway string, closed int) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.writeErrs > 0 {
		s.writeErrs--
		return errors.New("redis down")
	}
	if s.counts[userID][gateway] -= closed; s.counts[userID][gateway] <= 0 {
		delete(s.counts[userID], gateway)
		s.users[gateway][userID] = false
	}
	return nil
}

func (s *fakeStore) UnindexConnections(_ context.Context, userID, gateway string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.users[gateway][userID] = false
	return nil
}

func (s *fakeStore) SetConnections(_ context.Context, userID, gateway string, count int) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.writeErrs > 0 {
		s.writeErrs--
		return errors.New("redis down")
	}
	if s.counts[userID] == nil {
		s.counts[userID] = make(map[string]int)
	}
	if s.users[gateway] == nil {
		s.users[gateway] = make(map[string]bool)
	}
	s.counts[userID][gateway] = count
	s.users[gateway][userID] = count > 0
	return nil
}

func (s *fakeStore) Heartbeat(_ context.Context, gateway string, ttl time.Duration) (bool, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.dead[gateway] {
		return false, true, nil
	}
	_, registered := s.gateways[gateway]
	s.gateways[gateway] = time.Now().Add(ttl)
	return registered, false, nil
}

func (s *fakeStore) ExpiredGateways(context.Context, int64) ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var expired []string
	for gateway, deadline := range s.gateways {
		if time.Now().After(deadline) {
			expired = append(expired, gateway)
		}
	}
	return expired, nil
}

func (s *fakeStore) ClaimGateway(_ context.Context, gateway string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.claimed[gateway] {
		return false, nil
	}
	s.claimed[gateway] = true
	return true, nil
}

func (s *fakeStore) GatewayUsers(_ context.Context, gateway string, _ uint64) ([]string, uint64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var users []string
	for userID, present := range s.users[gateway] {
		if present {
			users = append(users, userID)
		}
	}
	return users, 0, nil
}

func (s *fakeStore) RemoveGatewayConnections(_ context.Context, gateway string, users []string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, userID := range users {
		delete(s.counts[userID], gateway)
	}
	return nil
}

func (s *fakeStore) ForgetGateway(_ context.Context, gateway string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.dead[gateway] = true
	delete(s.gateways, gateway)
	delete(s.users, gateway)
	return nil
}

type fakeState struct {
	removed chan string
	renewed chan struct{}
}

func newFakeState() *fakeState {
	return &fakeState{removed: make(chan string, 4), renewed: make(chan struct{}, 4)}
}

func (s *fakeState) RemoveGateway(_ context.Context, gateway string) error {
	select {
	case s.removed <- gateway:
	default:
	}
	return nil
}

func (s *fakeState) Renew() {
	select {
	case s.renewed <- struct{}{}:
	default:
	}
}

func testFleet(store *fakeStore) *Fleet { return testFleetWith(store, newFakeState()) }

func testFleetWith(store Store, state GatewayState) *Fleet {
	return New(store, state, Config{ConnectionLimit: 2, Heartbeat: 20 * time.Millisecond, TTL: 60 * time.Millisecond, Timeout: time.Second}, slog.New(slog.NewTextHandler(io.Discard, nil)))
}

type blockedCountWriteStore struct {
	*fakeStore
	writing chan struct{}
	resume  chan struct{}
}

func (s *blockedCountWriteStore) SetConnections(ctx context.Context, userID, gateway string, count int) error {
	if s.writing != nil {
		close(s.writing)
		s.writing = nil
		select {
		case <-s.resume:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return s.fakeStore.SetConnections(ctx, userID, gateway, count)
}

func TestFleetSerializesCountWritesWithAdmissionForTheSameUser(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		writing := make(chan struct{})
		store := &blockedCountWriteStore{fakeStore: newFakeStore(), writing: writing, resume: make(chan struct{})}
		f := testFleetWith(store, newFakeState())
		if _, _, err := store.Heartbeat(t.Context(), f.ID(), f.config.TTL); err != nil {
			t.Fatal(err)
		}
		for range 2 {
			if admitted, err := f.Admit(t.Context(), "alice"); err != nil || !admitted {
				t.Fatalf("initial admission = %v, %v", admitted, err)
			}
		}
		f.Release("alice")
		ctx, cancel := context.WithCancel(t.Context())
		stopped := make(chan struct{})
		go func() {
			f.writeCounts(ctx)
			close(stopped)
		}()
		defer func() {
			cancel()
			<-stopped
		}()
		<-writing

		admission := make(chan error, 1)
		go func() {
			admitted, err := f.Admit(ctx, "alice")
			if err == nil && !admitted {
				err = errors.New("admission rejected")
			}
			admission <- err
		}()
		synctest.Wait()
		if len(admission) > 0 {
			t.Fatal("admission completed while the older count was still being written")
		}
		close(store.resume)
		if err := <-admission; err != nil {
			t.Fatal(err)
		}
		if got := store.total("alice"); got != 2 {
			t.Fatalf("count after admission = %d, want 2", got)
		}
	})
}

func eventually(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatal("condition not reached")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestFleetAdmitsWithinLimitAndWritesReleases(t *testing.T) {
	store := newFakeStore()
	f := testFleet(store)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go f.Run(ctx)
	for i, want := range []bool{true, true, false} {
		if admitted, err := f.Admit(ctx, "alice"); err != nil || admitted != want {
			t.Fatalf("admit %d = %v, %v; want %v", i, admitted, err, want)
		}
	}
	store.mu.Lock()
	store.writeErrs = 1
	store.mu.Unlock()
	f.Release("alice")
	eventually(t, func() bool { return store.total("alice") == 1 })
	if admitted, err := f.Admit(ctx, "alice"); err != nil || !admitted {
		t.Fatalf("readmit = %v, %v", admitted, err)
	}
	f.Release("alice")
	eventually(t, func() bool { return store.total("alice") == 1 })
	store.admitErr = errors.New("redis down")
	if _, err := f.Admit(ctx, "alice"); err == nil {
		t.Fatal("admission error was hidden")
	}
	eventually(t, func() bool { return store.total("alice") == 1 })
}

func TestFleetRemovesDeadGatewaysAndRenewsItsOwnIdentity(t *testing.T) {
	store := newFakeStore()
	survivorState, crashedState := newFakeState(), newFakeState()
	survivor, crashed := testFleetWith(store, survivorState), testFleetWith(store, crashedState)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if _, err := crashed.Admit(ctx, "bob"); err != nil {
		t.Fatal(err)
	}
	crashedCtx, crash := context.WithCancel(ctx)
	go crashed.Run(crashedCtx)
	eventually(t, func() bool {
		store.mu.Lock()
		defer store.mu.Unlock()
		_, ok := store.gateways[crashed.ID()]
		return ok
	})
	crash()
	go survivor.Run(ctx)
	select {
	case gateway := <-survivorState.removed:
		if gateway != crashed.ID() {
			t.Fatalf("cleaned = %s, want %s", gateway, crashed.ID())
		}
	case <-time.After(2 * time.Second):
		t.Fatal("dead gateway was not removed")
	}
	eventually(t, func() bool {
		store.mu.Lock()
		defer store.mu.Unlock()
		return store.dead[crashed.ID()]
	})
	if store.total("bob") != 0 {
		t.Fatal("dead gateway's counts were not cleared")
	}
	old := crashed.ID()
	crashed.heartbeat(ctx)
	if crashed.ID() == old {
		t.Fatal("removed gateway kept its identity")
	}
	select {
	case <-crashedState.renewed:
	case <-time.After(time.Second):
		t.Fatal("state was not rewritten under the new identity")
	}
}

func TestFleetAdmissionGivesUpWaitingWhenItsContextEnds(t *testing.T) {
	f := testFleet(newFakeStore())
	unlock, err := f.lockUser(context.Background(), "alice")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if _, err := f.Admit(ctx, "alice"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("admit while locked = %v", err)
	}
	unlock()
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.locks) != 0 || f.counts["alice"] != 0 {
		t.Fatalf("locks=%d counts=%v", len(f.locks), f.counts)
	}
}

func TestFleetRestoresCountsAfterIdentityRecoveryAtAPacedBudget(t *testing.T) {
	store := newFakeStore()
	f := New(store, newFakeState(), Config{ConnectionLimit: 2, Heartbeat: time.Hour, TTL: 3 * time.Hour, Timeout: time.Second, RepairBudget: 1}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ctx := context.Background()
	for _, userID := range []string{"alice", "bob"} {
		if _, err := f.Admit(ctx, userID); err != nil {
			t.Fatal(err)
		}
	}
	old := f.ID()
	store.mu.Lock()
	store.dead[old] = true
	clear(store.counts)
	store.mu.Unlock()
	f.heartbeat(ctx)
	if f.ID() == old {
		t.Fatal("identity was not renewed")
	}
	if admitted, err := f.Admit(ctx, "carol"); err != nil || !admitted {
		t.Fatalf("admit during paced restore = %v, %v", admitted, err)
	}
	f.repairCounts(ctx)
	if restored := store.total("alice") + store.total("bob"); restored > 1 {
		t.Fatalf("counts restored in one pass = %d, want at most the budget of 1", restored)
	}
	f.repairCounts(ctx)
	f.repairCounts(ctx)
	if store.total("alice") != 1 || store.total("bob") != 1 {
		t.Fatalf("counts alice=%d bob=%d, want both restored", store.total("alice"), store.total("bob"))
	}
}

func TestFleetRepairsRolledBackCountsAfterAnAdmissionFault(t *testing.T) {
	store := newFakeStore()
	f := testFleet(store)
	ctx := context.Background()
	if _, err := f.Admit(ctx, "alice"); err != nil {
		t.Fatal(err)
	}
	f.repairCounts(ctx)
	store.mu.Lock()
	delete(store.counts, "alice")
	store.admitErr = errors.New("redis failover")
	store.mu.Unlock()
	f.repairCounts(ctx)
	if store.total("alice") != 0 {
		t.Fatal("a healthy gateway rewrote counts without a detected fault")
	}
	if _, err := f.Admit(ctx, "bob"); err == nil {
		t.Fatal("admission fault was hidden")
	}
	store.mu.Lock()
	store.admitErr = nil
	store.mu.Unlock()
	f.repairCounts(ctx)
	if store.total("alice") != 1 {
		t.Fatalf("alice count = %d, want the rolled-back count repaired", store.total("alice"))
	}
}

func TestFailedRepairWritesStayWithinThePacedBudget(t *testing.T) {
	store := newFakeStore()
	f := testFleet(store)
	f.config.RepairBudget = 2
	ctx := t.Context()
	for _, userID := range []string{"alice", "bob", "carol"} {
		if admitted, err := f.Admit(ctx, userID); err != nil || !admitted {
			t.Fatalf("admit %s = %v, %v", userID, admitted, err)
		}
	}
	clear(store.counts)
	store.writeErrs = 2
	f.requestRepair()
	f.repairCounts(ctx)
	f.writeDirty(ctx)
	total := func() int { return store.total("alice") + store.total("bob") + store.total("carol") }
	if got := total(); got != 0 {
		t.Fatalf("unpaced writer restored %d failed repairs", got)
	}
	f.repairCounts(ctx)
	if got := total(); got < 1 || got > 2 {
		t.Fatalf("one paced batch restored %d counts, want progress within the budget of 2", got)
	}
	f.repairCounts(ctx)
	if got := total(); got != 3 {
		t.Fatalf("paced retries restored %d counts, want 3", got)
	}
}

type failingPresenceState struct{ *fakeState }

func (failingPresenceState) RemoveGateway(context.Context, string) error {
	return errors.New("presence Redis down")
}

func TestFleetClearsDeadGatewayCountsWhenPresenceCleanupFails(t *testing.T) {
	store := newFakeStore()
	crashed := testFleet(store)
	ctx := context.Background()
	if _, err := crashed.Admit(ctx, "bob"); err != nil {
		t.Fatal(err)
	}
	survivor := testFleetWith(store, failingPresenceState{newFakeState()})
	if err := survivor.clean(ctx, crashed.ID(), nil); err == nil {
		t.Fatal("presence failure was hidden")
	}
	if store.total("bob") != 0 {
		t.Fatalf("bob count = %d, want cleared despite the presence failure", store.total("bob"))
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	if store.dead[crashed.ID()] {
		t.Fatal("gateway was forgotten before its presence was cleaned")
	}
}

type blockedPresenceState struct {
	*fakeState
	resume chan struct{}
}

func (s blockedPresenceState) RemoveGateway(context.Context, string) error {
	<-s.resume
	return nil
}

func TestFleetClearsDeadGatewayCountsWhilePresenceCleanupWaits(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		store := newFakeStore()
		crashed := testFleet(store)
		ctx := t.Context()
		if admitted, err := crashed.Admit(ctx, "bob"); err != nil || !admitted {
			t.Fatalf("admit = %v, %v", admitted, err)
		}
		presence := blockedPresenceState{fakeState: newFakeState(), resume: make(chan struct{})}
		survivor := testFleetWith(store, presence)
		done := make(chan error, 1)
		go func() { done <- survivor.clean(ctx, crashed.ID(), nil) }()
		synctest.Wait()
		total, forgotten := store.total("bob"), store.dead[crashed.ID()]
		close(presence.resume)
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		if total != 0 || forgotten {
			t.Fatalf("while presence waited: count=%d forgotten=%v, want cleared count and retained identity", total, forgotten)
		}
	})
}

func TestFencedGatewayRotatesWhenItsDeadMarkerIsMissing(t *testing.T) {
	store := newFakeStore()
	state := newFakeState()
	f := testFleetWith(store, state)
	ctx := t.Context()
	f.heartbeat(ctx)
	<-state.renewed
	old := f.ID()
	f.PresenceFenced(old)
	f.PresenceFenced(old)
	if _, writable := f.PresenceIdentity(); writable {
		t.Fatal("a fenced identity stayed writable")
	}
	f.heartbeat(ctx)
	next, writable := f.PresenceIdentity()
	if !writable || next == old {
		t.Fatalf("next identity = %q writable=%v, want a registered replacement for %q", next, writable, old)
	}
	f.PresenceFenced(old)
	f.heartbeat(ctx)
	if current, writable := f.PresenceIdentity(); !writable || next != current {
		t.Fatalf("late notice rotated live gateway %q to %q", next, current)
	}
	if len(state.renewed) != 1 {
		t.Fatalf("renewals = %d, want one for the fenced identity", len(state.renewed))
	}
}

func TestFleetWithholdsPresenceIdentityWithoutARecentAcceptedHeartbeat(t *testing.T) {
	store := newFakeStore()
	f := testFleet(store)
	if _, current := f.PresenceIdentity(); current {
		t.Fatal("presence identity is current before any heartbeat")
	}
	f.heartbeat(context.Background())
	if id, current := f.PresenceIdentity(); !current || id != f.ID() {
		t.Fatalf("identity = %q current=%v after a heartbeat", id, current)
	}
	f.mu.Lock()
	f.acceptedBeat = time.Now().Add(-f.config.TTL)
	f.mu.Unlock()
	if _, current := f.PresenceIdentity(); current {
		t.Fatal("presence identity stayed current after the registration could expire")
	}
}

type failingHeartbeatStore struct {
	*fakeStore
	err error
}

func (s *failingHeartbeatStore) Heartbeat(ctx context.Context, gateway string, ttl time.Duration) (bool, bool, error) {
	if s.err != nil {
		return false, false, s.err
	}
	return s.fakeStore.Heartbeat(ctx, gateway, ttl)
}

func TestFleetRecordsOnlyHeartbeatsRedisAccepted(t *testing.T) {
	store := &failingHeartbeatStore{fakeStore: newFakeStore(), err: errors.New("redis down")}
	var beats []time.Time
	gateway := New(store, newFakeState(), Config{ConnectionLimit: 2, Heartbeat: time.Second, TTL: 3 * time.Second, Timeout: time.Second, OnHeartbeat: func(at time.Time) {
		beats = append(beats, at)
	}}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ctx := context.Background()
	gateway.heartbeat(ctx)
	if len(beats) != 0 {
		t.Fatalf("recorded %d heartbeats while Redis failed, want 0", len(beats))
	}
	store.err = nil
	gateway.heartbeat(ctx)
	gateway.heartbeat(ctx)
	if len(beats) != 2 {
		t.Fatalf("recorded %d heartbeats, want 2", len(beats))
	}
	old := gateway.ID()
	store.mu.Lock()
	store.dead[old] = true
	store.mu.Unlock()
	gateway.heartbeat(ctx)
	if gateway.ID() == old || len(beats) != 3 {
		t.Fatalf("after removal: identity changed = %v, beats = %d, want new identity and one more beat", gateway.ID() != old, len(beats))
	}
}

type failingCountSlot struct{ *fakeStore }

func (s failingCountSlot) SetConnections(ctx context.Context, user, gateway string, count int) error {
	if user == "alice" {
		return errors.New("count slot unavailable")
	}
	return s.fakeStore.SetConnections(ctx, user, gateway, count)
}

func TestLaterRepairDiscoversHealthyUsersDespiteAFailingSlot(t *testing.T) {
	store := newFakeStore()
	f := testFleetWith(failingCountSlot{store}, newFakeState())
	f.config.RepairBudget = 1
	ctx := t.Context()
	if admitted, err := f.Admit(ctx, "alice"); err != nil || !admitted {
		t.Fatalf("admit alice = %v, %v", admitted, err)
	}
	f.requestRepair()
	f.repairCounts(ctx)
	if admitted, err := f.Admit(ctx, "bob"); err != nil || !admitted {
		t.Fatalf("admit bob = %v, %v", admitted, err)
	}
	delete(store.counts, "bob")
	f.requestRepair()
	f.repairCounts(ctx)
	f.repairCounts(ctx)
	if got := store.total("bob"); got != 1 {
		t.Fatalf("healthy user count = %d, want one repaired count even while alice's slot is down", got)
	}
}

func TestRotationWaitsForAnInFlightRepairWrite(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		store := &blockedCountWriteStore{fakeStore: newFakeStore(), writing: make(chan struct{}), resume: make(chan struct{})}
		f := testFleetWith(store, newFakeState())
		ctx := t.Context()
		f.heartbeat(ctx)
		old := f.ID()
		if admitted, err := f.Admit(ctx, "bob"); err != nil || !admitted {
			t.Fatalf("admit = %v, %v", admitted, err)
		}
		f.requestRepair()
		done := make(chan struct{})
		go func() { defer close(done); f.repairCounts(ctx) }()
		synctest.Wait()
		f.Release("bob")
		f.PresenceFenced(old)
		rotationCouldStart := f.admissionGate.TryLock()
		if rotationCouldStart {
			f.admissionGate.Unlock()
		}
		close(store.resume)
		<-done
		if rotationCouldStart {
			t.Fatal("identity rotation could start before the write completed")
		}
		f.heartbeat(ctx)
		if f.ID() == old {
			t.Fatal("identity did not rotate after the write")
		}
	})
}

func TestRoutineHeartbeatCompletesWhileACountWriteWaits(t *testing.T) {
	writing := make(chan struct{})
	store := &blockedCountWriteStore{fakeStore: newFakeStore(), writing: writing, resume: make(chan struct{})}
	f := testFleetWith(store, newFakeState())
	f.config.Timeout = 5 * time.Second
	ctx := t.Context()
	f.heartbeat(ctx)
	id := f.ID()
	if admitted, err := f.Admit(ctx, "alice"); err != nil || !admitted {
		t.Fatalf("admit = %v, %v", admitted, err)
	}
	written := make(chan error, 1)
	go func() { written <- f.writeUserCount(ctx, "alice") }()
	<-writing
	beat := make(chan struct{})
	go func() { defer close(beat); f.heartbeat(ctx) }()
	select {
	case <-beat:
	case <-time.After(time.Second):
		t.Error("ordinary heartbeat waited behind the count write")
	}
	close(store.resume)
	if err := <-written; err != nil {
		t.Fatal(err)
	}
	<-beat
	if f.ID() != id {
		t.Fatal("ordinary heartbeat rotated an active identity")
	}
}
