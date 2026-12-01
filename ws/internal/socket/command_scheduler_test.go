package socket

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"messenger/ws/internal/config"
	"messenger/ws/internal/monitoring"
	"messenger/ws/internal/presence"
	"messenger/ws/internal/protocol"
	"messenger/ws/internal/roomname"
	"messenger/ws/internal/ticket"
)

type gatedCommands struct {
	serverTestDependencies
	mu      sync.Mutex
	order   []string
	started chan string
	gates   map[string]chan struct{}

	authorized map[string]bool
	abandon    chan struct{}
}

func newGatedCommands() *gatedCommands {
	return &gatedCommands{started: make(chan string, 256), gates: make(map[string]chan struct{}), authorized: make(map[string]bool), abandon: make(chan struct{})}
}

func (g *gatedCommands) gate(name string) chan struct{} {
	g.mu.Lock()
	defer g.mu.Unlock()
	gate, exists := g.gates[name]
	if !exists {
		gate = make(chan struct{})
		g.gates[name] = gate
	}
	return gate
}

func (g *gatedCommands) hold(ctx context.Context, name string) error {
	g.mu.Lock()
	g.order = append(g.order, name)
	g.mu.Unlock()
	g.started <- name
	select {
	case <-g.gate(name):
		return nil
	case <-g.abandon:
		return context.Canceled
	case <-ctx.Done():
	}
	select {
	case <-g.gate(name):
	case <-g.abandon:
	}
	return ctx.Err()
}

func (g *gatedCommands) release(names ...string) {
	for _, name := range names {
		close(g.gate(name))
	}
}

func (g *gatedCommands) Publish(ctx context.Context, command protocol.SendCommand) error {
	return g.hold(ctx, command.RequestID)
}

func (g *gatedCommands) PublishBatch(ctx context.Context, command protocol.SendBatchCommand) error {
	return g.hold(ctx, command.Items[0].RequestID)
}

func (g *gatedCommands) Watch(ctx context.Context, _ presence.Watcher, add, _ []string, _ bool) error {
	return g.hold(ctx, add[0])
}

func (g *gatedCommands) WatchOnlineCount(ctx context.Context, _ presence.Watcher, chatID string) error {
	return g.hold(ctx, chatID)
}

func (g *gatedCommands) AuthorizeGroup(ctx context.Context, _, chatID string) (string, error) {
	g.mu.Lock()
	first := !g.authorized[chatID]
	g.authorized[chatID] = true
	g.mu.Unlock()
	if first {
		if err := g.hold(ctx, "subscribe:"+chatID); err != nil {
			return "", err
		}
	}
	return roomname.Group(chatID), nil
}

func (g *gatedCommands) AuthorizeGroups(ctx context.Context, token string, chatIDs []string) (map[string]bool, error) {
	allowed := make(map[string]bool, len(chatIDs))
	for _, chatID := range chatIDs {
		if _, err := g.AuthorizeGroup(ctx, token, chatID); err != nil {
			return nil, err
		}
		allowed[chatID] = true
	}
	return allowed, nil
}

func (g *gatedCommands) awaitStart(t *testing.T, want string) {
	t.Helper()
	select {
	case got := <-g.started:
		if got != want {
			t.Fatalf("started %q, want %q", got, want)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("%q did not start", want)
	}
}

func (g *gatedCommands) quiet(t *testing.T) {
	t.Helper()
	select {
	case got := <-g.started:
		t.Fatalf("%q started while its socket or pool was busy", got)
	case <-time.After(50 * time.Millisecond):
	}
}

func (g *gatedCommands) history() []string {
	g.mu.Lock()
	defer g.mu.Unlock()
	return append([]string(nil), g.order...)
}

type schedulerFixture struct {
	server   *Server
	commands *gatedCommands
}

func newSchedulerFixture(t *testing.T, cfg config.Config) *schedulerFixture {
	t.Helper()
	commands := newGatedCommands()
	dependencies := testDependencies(&raceRooms{})
	dependencies.Publisher, dependencies.Watchers, dependencies.GroupAuthorizer = commands, commands, commands
	cfg.MaxGroupAuths, cfg.QueueItems, cfg.QueueBytes = 8, 64, 65536
	cfg.APITimeout, cfg.ConfirmTimeout = 5*time.Second, 5*time.Second
	cfg.PendingACKLimit, cfg.ACKTimeout, cfg.MaxRoomsPerConnection = 8, time.Second, 200
	cfg.SubscribeRate, cfg.SubscribeWindow, cfg.GroupLease = 10, time.Second, time.Minute
	if cfg.SendWorkers == 0 {
		cfg.SendWorkers = 1
	}
	if cfg.SubscriptionWorkers == 0 {
		cfg.SubscriptionWorkers = 1
	}
	if cfg.PresenceWorkers == 0 {
		cfg.PresenceWorkers = 1
	}
	server := newTestServer(t, cfg, dependencies)
	t.Cleanup(func() { close(commands.abandon) })
	return &schedulerFixture{server: server, commands: commands}
}

func (f *schedulerFixture) socket(t *testing.T, user string) *Connection {
	t.Helper()
	connection := newConnection(f.server, nil, ticket.Identity{UserID: user, SessionID: user})
	t.Cleanup(connection.Close)
	return connection
}

func sendFrame(requestID string) protocol.Frame {
	return protocol.Frame{Type: protocol.FrameSend, ChatID: raceChatID, RequestID: requestID, Body: "hello"}
}

func presenceFrame(userID string) protocol.Frame {
	return protocol.Frame{Type: protocol.FrameWatchPresence, Add: []string{userID}}
}

func mustEnqueue(t *testing.T, connection *Connection, frame protocol.Frame) {
	t.Helper()
	if err := connection.enqueueCommand(frame, 100); err != nil {
		t.Fatalf("enqueue %s: %v", frame.Type, err)
	}
}

func commandUsage(server *Server) (items, bytes, ready int) {
	for _, pool := range server.commands.pools {
		pool.mu.Lock()
		items += pool.budget.items
		bytes += pool.budget.bytes
		ready += pool.ready.Len()
		pool.mu.Unlock()
	}
	return items, bytes, ready
}

func eventually(t *testing.T, what string, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestClosedSocketsLeaveNoReadyEntries(t *testing.T) {
	f := newSchedulerFixture(t, config.Config{CommandQueueItems: 8, CommandQueueBytes: 8192})
	busy := f.socket(t, "busy")
	mustEnqueue(t, busy, sendFrame("running"))
	f.commands.awaitStart(t, "running")
	for round := range 50 {
		churned := f.socket(t, fmt.Sprintf("churn-%d", round))
		admitted := make(chan error, 1)
		go func() { admitted <- churned.enqueueCommand(sendFrame(fmt.Sprintf("dropped-%d", round)), 100) }()
		select {
		case err := <-admitted:
			if err != nil {
				t.Fatalf("round %d: %v", round, err)
			}
		case <-time.After(time.Second):
			t.Fatalf("round %d: scheduling blocked behind closed sockets", round)
		}
		churned.Close()
		if items, _, ready := commandUsage(f.server); items != 1 || ready != 0 {
			t.Fatalf("round %d: items=%d ready=%d after close, want only the running send", round, items, ready)
		}
	}
	survivor := f.socket(t, "survivor")
	mustEnqueue(t, survivor, sendFrame("after-churn"))
	f.commands.release("running")
	f.commands.awaitStart(t, "after-churn")
	f.commands.release("after-churn")
	eventually(t, "released capacity", func() bool { items, bytes, _ := commandUsage(f.server); return items == 0 && bytes == 0 })
}

func TestBlockedSendsLeaveSubscriptionPoolFree(t *testing.T) {
	f := newSchedulerFixture(t, config.Config{})
	sender := f.socket(t, "sender")
	mustEnqueue(t, sender, sendFrame("stalled"))
	f.commands.awaitStart(t, "stalled")
	other := f.socket(t, "watcher")
	mustEnqueue(t, other, presenceFrame("subject"))
	f.commands.awaitStart(t, "subject")
	f.commands.release("subject", "stalled")
}

func TestSocketsTakeOneCommandTurnEach(t *testing.T) {
	f := newSchedulerFixture(t, config.Config{})
	first := f.socket(t, "first")
	second := f.socket(t, "second")
	mustEnqueue(t, first, presenceFrame("first-1"))
	f.commands.awaitStart(t, "first-1")
	mustEnqueue(t, first, presenceFrame("first-2"))
	mustEnqueue(t, first, presenceFrame("first-3"))
	mustEnqueue(t, second, presenceFrame("second-1"))
	f.commands.release("first-1")
	f.commands.awaitStart(t, "second-1")
	f.commands.release("second-1")
	f.commands.awaitStart(t, "first-2")
	f.commands.release("first-2")
	f.commands.awaitStart(t, "first-3")
	f.commands.release("first-3")
}

func TestCommandClassesKeepReservedCapacity(t *testing.T) {
	f := newSchedulerFixture(t, config.Config{PresenceWorkers: 2, CommandQueueItems: 4, CommandQueueBytes: 8192, ConnectionCommandItems: 2, ConnectionCommandBytes: 8192})
	sender := f.socket(t, "sender")
	mustEnqueue(t, sender, sendFrame("send-running"))
	f.commands.awaitStart(t, "send-running")
	if err := sender.enqueueCommand(sendFrame("socket-send-overflow"), 100); !errors.Is(err, errCommandCapacity) {
		t.Fatalf("second send on one socket = %v, want capacity error", err)
	}
	mustEnqueue(t, sender, presenceFrame("socket-watch-reserved"))
	f.commands.awaitStart(t, "socket-watch-reserved")
	other := f.socket(t, "other-sender")
	mustEnqueue(t, other, sendFrame("send-queued"))
	third := f.socket(t, "third")
	if err := third.enqueueCommand(sendFrame("gateway-send-overflow"), 100); !errors.Is(err, errCommandCapacity) {
		t.Fatalf("send beyond gateway send capacity = %v, want capacity error", err)
	}
	mustEnqueue(t, third, presenceFrame("gateway-watch-reserved"))
	f.commands.awaitStart(t, "gateway-watch-reserved")
	fourth := f.socket(t, "fourth")
	if err := fourth.enqueueCommand(presenceFrame("gateway-watch-overflow"), 100); !errors.Is(err, errCommandCapacity) {
		t.Fatalf("watch beyond gateway subscription capacity = %v, want capacity error", err)
	}
	f.commands.release("send-running", "socket-watch-reserved", "send-queued", "gateway-watch-reserved")
	eventually(t, "released capacity", func() bool { items, _, _ := commandUsage(f.server); return items == 0 })
}

func TestCommandClassesKeepReservedBytes(t *testing.T) {
	f := newSchedulerFixture(t, config.Config{PresenceWorkers: 2, CommandQueueItems: 64, CommandQueueBytes: 1000, ConnectionCommandItems: 16, ConnectionCommandBytes: 400})
	enqueue := func(connection *Connection, frame protocol.Frame, bytes int) error {
		return connection.enqueueCommand(frame, bytes)
	}
	sender := f.socket(t, "byte-sender")
	if err := enqueue(sender, sendFrame("bytes-running"), 150); err != nil {
		t.Fatal(err)
	}
	f.commands.awaitStart(t, "bytes-running")
	if err := enqueue(sender, sendFrame("socket-bytes-overflow"), 100); !errors.Is(err, errCommandCapacity) {
		t.Fatalf("send beyond the socket's send bytes = %v, want capacity error", err)
	}
	if err := enqueue(sender, presenceFrame("socket-bytes-watch"), 150); err != nil {
		t.Fatalf("watch within the socket's subscription bytes = %v", err)
	}
	f.commands.awaitStart(t, "socket-bytes-watch")
	for i := range 2 {
		if err := enqueue(f.socket(t, fmt.Sprintf("byte-filler-%d", i)), sendFrame(fmt.Sprintf("bytes-filler-%d", i)), 150); err != nil {
			t.Fatal(err)
		}
	}
	last := f.socket(t, "byte-last")
	if err := enqueue(last, sendFrame("gateway-bytes-overflow"), 100); !errors.Is(err, errCommandCapacity) {
		t.Fatalf("send beyond the gateway's send bytes = %v, want capacity error", err)
	}
	if err := enqueue(last, presenceFrame("gateway-bytes-watch"), 100); err != nil {
		t.Fatalf("watch within the gateway's subscription bytes = %v", err)
	}
	f.commands.awaitStart(t, "gateway-bytes-watch")
	f.commands.release("bytes-running", "socket-bytes-watch", "bytes-filler-0", "bytes-filler-1", "gateway-bytes-watch")
	eventually(t, "released bytes", func() bool { _, bytes, _ := commandUsage(f.server); return bytes == 0 })
}

func TestClosingSocketKeepsRunningCommandChargedUntilItExits(t *testing.T) {
	f := newSchedulerFixture(t, config.Config{CommandQueueItems: 8, CommandQueueBytes: 8192})
	connection := f.socket(t, "closing")
	mustEnqueue(t, connection, sendFrame("in-flight"))
	f.commands.awaitStart(t, "in-flight")
	mustEnqueue(t, connection, presenceFrame("watch-in-flight"))
	f.commands.awaitStart(t, "watch-in-flight")
	mustEnqueue(t, connection, sendFrame("never-published"))
	mustEnqueue(t, connection, presenceFrame("never-watched"))
	connection.Close()
	if items, bytes, ready := commandUsage(f.server); items != 2 || bytes != 200 || ready != 0 {
		t.Fatalf("after close items=%d bytes=%d ready=%d, want the two in-flight commands only", items, bytes, ready)
	}
	f.commands.release("in-flight", "watch-in-flight")
	eventually(t, "running command refund", func() bool { items, bytes, _ := commandUsage(f.server); return items == 0 && bytes == 0 })
	f.commands.quiet(t)
	if order := f.commands.history(); len(order) != 2 || order[0] != "in-flight" || order[1] != "watch-in-flight" {
		t.Fatalf("handled %v after close, want only the in-flight commands", order)
	}
}

func TestServerCloseJoinsBusyWorkers(t *testing.T) {
	f := newSchedulerFixture(t, config.Config{SendWorkers: 2, SubscriptionWorkers: 2, PresenceWorkers: 2})
	for i := range 2 {
		connection := f.socket(t, fmt.Sprintf("busy-%d", i))
		mustEnqueue(t, connection, sendFrame(fmt.Sprintf("send-%d", i)))
		mustEnqueue(t, f.socket(t, fmt.Sprintf("watching-%d", i)), presenceFrame(fmt.Sprintf("watch-%d", i)))
	}
	for range 4 {
		select {
		case <-f.commands.started:
		case <-time.After(2 * time.Second):
			t.Fatal("busy commands did not start")
		}
	}
	closed := make(chan struct{})
	go func() { f.server.Close(); close(closed) }()
	time.Sleep(20 * time.Millisecond)
	select {
	case <-closed:
		t.Fatal("server closed before its workers returned")
	default:
	}
	f.commands.release("send-0", "send-1", "watch-0", "watch-1")
	select {
	case <-closed:
	case <-time.After(2 * time.Second):
		t.Fatal("server close did not join command workers")
	}
	if items, bytes, ready := commandUsage(f.server); items != 0 || bytes != 0 || ready != 0 {
		t.Fatalf("after shutdown items=%d bytes=%d ready=%d", items, bytes, ready)
	}
}

func TestServerRejectsCommandLimitsWithoutRoomForBothPools(t *testing.T) {
	for name, cfg := range map[string]config.Config{
		"one socket item":            {ConnectionCommandItems: 1},
		"one gateway byte":           {CommandQueueBytes: 1},
		"socket bytes below a frame": {ConnectionCommandBytes: 2, MaxFrameBytes: 32768},
		"negative workers":           {SendWorkers: -1},
		"negative inbound":           {InboundByteRate: -1},
	} {
		t.Run(name, func(t *testing.T) {
			cfg.MaxGroupAuths, cfg.QueueItems, cfg.QueueBytes = 1, 1, 1
			registry := prometheus.NewRegistry()
			if server, err := NewServer(context.Background(), cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), testDependencies(&raceRooms{}), registry, monitoring.New(registry)); err == nil {
				server.Close()
				t.Fatalf("accepted %+v", cfg)
			}
		})
	}
}
