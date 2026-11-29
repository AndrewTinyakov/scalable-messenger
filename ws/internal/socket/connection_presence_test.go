package socket

import (
	"context"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"messenger/ws/internal/config"
	"messenger/ws/internal/presence"
	"messenger/ws/internal/protocol"
	"messenger/ws/internal/ticket"
)

type recordingPresence struct {
	serverTestDependencies
	mu      sync.Mutex
	active  []bool
	visible []bool
	removed int
	watched [][]string
}

func (r *recordingPresence) SetActive(_ string, active bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.active = append(r.active, active)
}
func (r *recordingPresence) ApplyVisibility(w presence.Watcher) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.visible = append(r.visible, w.PresenceVisible())
}
func (r *recordingPresence) Remove(presence.Watcher) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.removed++
}
func (r *recordingPresence) Watch(_ context.Context, _ presence.Watcher, add, _ []string, _ bool) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.watched = append(r.watched, add)
	return nil
}

func TestActivityAppliesLatestReportOncePerTick(t *testing.T) {
	cfg := config.Config{MaxGroupAuths: 8, QueueItems: 32, QueueBytes: 65536, APITimeout: time.Second, WriteTimeout: time.Second, PingInterval: time.Hour, IdleAfterHidden: 5 * time.Second, IdleAfterInput: 30 * time.Second, ReleaseAfterHidden: 5 * time.Minute}
	recorder := &recordingPresence{}
	dependencies := testDependencies(&sessionRooms{})
	dependencies.Presence, dependencies.Watchers = recorder, recorder
	s := newTestServer(t, cfg, dependencies)
	ticks := newActivityApplier(s)
	s.activity = ticks
	c := newConnection(s, nil, ticket.Identity{UserID: sessionTestUser, SessionID: strings.Repeat("a", 64)})
	c.reportActivity(false, false)
	c.startPresence()
	if event := (<-c.out).frame.Event(); event.Type != protocol.EventPresenceConfig || event.IdleAfterHiddenMS != 5000 || event.IdleAfterInputMS != 30000 || event.ReleaseAfterHiddenMS != 300000 {
		t.Fatalf("config = %+v", event)
	}
	assertPresence := func(step string, active, visible []bool) {
		t.Helper()
		recorder.mu.Lock()
		defer recorder.mu.Unlock()
		if !slices.Equal(recorder.active, active) || !slices.Equal(recorder.visible, visible) {
			t.Fatalf("%s: active=%v visible=%v, want active=%v visible=%v", step, recorder.active, recorder.visible, active, visible)
		}
	}
	for _, report := range [][2]bool{{true, true}, {false, false}, {true, true}, {false, false}} {
		c.reportActivity(report[0], report[1])
	}
	assertPresence("before the tick", []bool{true}, nil)
	if c.PresenceVisible() {
		t.Fatal("a first watch would not see the reported hidden state")
	}
	ticks.applyPending()
	assertPresence("first tick", []bool{true, false}, []bool{false})
	ticks.applyPending()
	assertPresence("tick without reports", []bool{true, false}, []bool{false})
	c.reportActivity(true, true)
	ticks.applyPending()
	assertPresence("trailing report", []bool{true, false, true}, []bool{false, true})
	if err := c.handle(protocol.Frame{Type: protocol.FrameWatchPresence, Version: 1, Add: []string{sessionTestUser}}); err != nil {
		t.Fatal(err)
	}
	c.reportActivity(false, false)
	c.Close()
	ticks.mu.Lock()
	retained := len(ticks.pending)
	ticks.mu.Unlock()
	if retained != 0 {
		t.Fatalf("closed socket kept %d pending activity entries", retained)
	}
	ticks.applyPending()
	assertPresence("after close", []bool{true, false, true, false}, []bool{false, true})
	recorder.mu.Lock()
	defer recorder.mu.Unlock()
	if recorder.removed != 1 || len(recorder.watched) != 1 {
		t.Fatalf("removed=%d watched=%v", recorder.removed, recorder.watched)
	}
}
