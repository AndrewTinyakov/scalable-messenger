package socket

import (
	"errors"
	"testing"
	"time"

	dto "github.com/prometheus/client_model/go"

	"messenger/ws/internal/config"
	"messenger/ws/internal/protocol"
)

func sendBatchFrame(requestID string) protocol.Frame {
	return protocol.Frame{Type: protocol.FrameSendBatch, ChatID: raceChatID, Items: []protocol.SendItem{{RequestID: requestID, Body: "hello"}}}
}

func subscribeFrame() protocol.Frame {
	return protocol.Frame{Type: protocol.FrameSubscribe, Kind: protocol.ChatGroup, ChatID: raceChatID}
}

func onlineFrame(chatID string) protocol.Frame {
	return protocol.Frame{Type: protocol.FrameWatchOnline, ChatID: chatID}
}

func TestBlockedPresenceWatchDoesNotDelayLaterSendOnItsSocket(t *testing.T) {
	f := newSchedulerFixture(t, config.Config{})
	connection := f.socket(t, "watching-sender")
	mustEnqueue(t, connection, presenceFrame("blocked-watch"))
	f.commands.awaitStart(t, "blocked-watch")
	mustEnqueue(t, connection, sendFrame("send-behind-watch"))
	f.commands.awaitStart(t, "send-behind-watch")
	mustEnqueue(t, connection, sendBatchFrame("batch-behind-watch"))
	f.commands.quiet(t)
	f.commands.release("send-behind-watch")
	f.commands.awaitStart(t, "batch-behind-watch")
	f.commands.release("batch-behind-watch", "blocked-watch")
	eventually(t, "released capacity", func() bool { items, _, _ := commandUsage(f.server); return items == 0 })
}

func TestPresenceLaneKeepsDeltasOrderedWhileSendRuns(t *testing.T) {
	f := newSchedulerFixture(t, config.Config{PresenceWorkers: 4})
	connection := f.socket(t, "ordered-deltas")
	mustEnqueue(t, connection, sendFrame("send-running"))
	f.commands.awaitStart(t, "send-running")
	mustEnqueue(t, connection, presenceFrame("delta-1"))
	mustEnqueue(t, connection, onlineFrame("delta-2"))
	mustEnqueue(t, connection, presenceFrame("delta-3"))
	f.commands.awaitStart(t, "delta-1")
	f.commands.quiet(t)
	f.commands.release("delta-1")
	f.commands.awaitStart(t, "delta-2")
	f.commands.quiet(t)
	f.commands.release("delta-2")
	f.commands.awaitStart(t, "delta-3")
	f.commands.release("delta-3", "send-running")
	eventually(t, "released capacity", func() bool { items, _, _ := commandUsage(f.server); return items == 0 })
}

func TestSendsKeepFIFOAcrossBatchesAndSubscriptionBarriers(t *testing.T) {
	f := newSchedulerFixture(t, config.Config{})
	connection := f.socket(t, "barriers")
	mustEnqueue(t, connection, sendFrame("send-1"))
	mustEnqueue(t, connection, sendBatchFrame("batch-2"))
	mustEnqueue(t, connection, subscribeFrame())
	mustEnqueue(t, connection, sendFrame("send-3"))
	mustEnqueue(t, connection, protocol.Frame{Type: protocol.FrameUnsubscribe, ChatID: raceChatID})
	mustEnqueue(t, connection, sendBatchFrame("batch-4"))
	for _, name := range []string{"send-1", "batch-2", "subscribe:" + raceChatID, "send-3", "batch-4"} {
		f.commands.awaitStart(t, name)
		f.commands.quiet(t)
		if name == "send-3" && connection.subscriptions.room(raceChatID) == "" {
			t.Fatal("send ran before the subscription it follows was established, or the unsubscribe overtook it")
		}
		if name == "batch-4" && connection.subscriptions.room(raceChatID) != "" {
			t.Fatal("batch ran before the unsubscribe that precedes it")
		}
		f.commands.release(name)
	}
	eventually(t, "released capacity", func() bool { items, _, _ := commandUsage(f.server); return items == 0 })
}

func TestPresenceFloodLeavesSendsAndSubscriptionsFree(t *testing.T) {
	f := newSchedulerFixture(t, config.Config{})
	first, queued := f.socket(t, "flood-first"), f.socket(t, "flood-queued")
	mustEnqueue(t, first, presenceFrame("flood-1"))
	f.commands.awaitStart(t, "flood-1")
	mustEnqueue(t, queued, presenceFrame("flood-2"))
	f.commands.quiet(t)
	for _, connection := range []*Connection{first, queued} {
		mustEnqueue(t, connection, sendFrame("send-"+connection.session.UserID))
		f.commands.awaitStart(t, "send-"+connection.session.UserID)
		f.commands.release("send-" + connection.session.UserID)
	}
	mustEnqueue(t, f.socket(t, "flood-subscriber"), subscribeFrame())
	f.commands.awaitStart(t, "subscribe:"+raceChatID)
	f.commands.release("subscribe:"+raceChatID, "flood-1")
	f.commands.awaitStart(t, "flood-2")
	f.commands.release("flood-2")
}

func TestClosingSocketDropsQueuedPresenceAndRefundsBudget(t *testing.T) {
	f := newSchedulerFixture(t, config.Config{})
	connection := f.socket(t, "closing-watcher")
	mustEnqueue(t, connection, presenceFrame("running-watch"))
	f.commands.awaitStart(t, "running-watch")
	mustEnqueue(t, connection, presenceFrame("dropped-watch"))
	other := f.socket(t, "waiting-watcher")
	mustEnqueue(t, other, presenceFrame("waiting-watch"))
	other.Close()
	if items, _, ready := commandUsage(f.server); items != 2 || ready != 0 {
		t.Fatalf("after closing the waiting socket items=%d ready=%d, want only the running watch and the dropped one", items, ready)
	}
	connection.Close()
	f.commands.release("running-watch")
	eventually(t, "released capacity", func() bool {
		items, bytes, ready := commandUsage(f.server)
		return items == 0 && bytes == 0 && ready == 0
	})
	f.commands.quiet(t)
	if order := f.commands.history(); len(order) != 1 {
		t.Fatalf("handled %v, want only the running watch", order)
	}
}

func TestCommandWaitsSeparateSocketPredecessorsFromReadyQueue(t *testing.T) {
	f := newSchedulerFixture(t, config.Config{})
	holder, waiter := f.socket(t, "wait-holder"), f.socket(t, "wait-waiter")
	mustEnqueue(t, holder, sendFrame("holding"))
	f.commands.awaitStart(t, "holding")
	mustEnqueue(t, waiter, sendBatchFrame("ready-queued"))
	mustEnqueue(t, holder, sendFrame("behind-predecessor"))
	time.Sleep(80 * time.Millisecond)
	f.commands.release("holding")
	f.commands.awaitStart(t, "ready-queued")
	time.Sleep(80 * time.Millisecond)
	f.commands.release("ready-queued")
	f.commands.awaitStart(t, "behind-predecessor")
	f.commands.release("behind-predecessor")
	eventually(t, "released capacity", func() bool { items, _, _ := commandUsage(f.server); return items == 0 })
	for _, want := range []struct {
		name, kind string
		min, max   float64
	}{
		{"messenger_ws_command_predecessor_wait_seconds", "send_batch", 0, 0.03},
		{"messenger_ws_command_ready_wait_seconds", "send_batch", 0.07, 5},
		{"messenger_ws_command_predecessor_wait_seconds", "send", 0.07, 5},
	} {
		if sum := histogramSum(t, f.server, want.name, want.kind, "started"); sum < want.min || sum > want.max {
			t.Fatalf("%s{kind=%s} sum=%.4fs, want within [%.2f, %.2f]", want.name, want.kind, sum, want.min, want.max)
		}
	}
}

func TestClosedCommandsRecordClosedWaits(t *testing.T) {
	f := newSchedulerFixture(t, config.Config{})
	connection := f.socket(t, "closed-waits")
	mustEnqueue(t, connection, sendFrame("running"))
	f.commands.awaitStart(t, "running")
	mustEnqueue(t, connection, sendFrame("never-started"))
	connection.Close()
	if sum := histogramSum(t, f.server, "messenger_ws_command_predecessor_wait_seconds", "send", "closed"); sum < 0 {
		t.Fatalf("closed predecessor wait sum=%v", sum)
	}
	if count := histogramCount(t, f.server, "messenger_ws_command_predecessor_wait_seconds", "send", "closed"); count != 1 {
		t.Fatalf("closed predecessor waits=%d, want the one dropped command", count)
	}
	if count := histogramCount(t, f.server, "messenger_ws_command_ready_wait_seconds", "send", "closed"); count != 0 {
		t.Fatalf("closed ready waits=%d, want none for a command that never became head", count)
	}
	f.commands.release("running")
}

func histogram(t *testing.T, server *Server, name, kind, outcome string) *dto.Histogram {
	t.Helper()
	families, err := server.registry.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, family := range families {
		if family.GetName() != name {
			continue
		}
		for _, metric := range family.GetMetric() {
			labels := map[string]string{}
			for _, label := range metric.GetLabel() {
				labels[label.GetName()] = label.GetValue()
			}
			if labels["kind"] == kind && labels["outcome"] == outcome {
				return metric.GetHistogram()
			}
		}
	}
	return &dto.Histogram{}
}

func histogramSum(t *testing.T, server *Server, name, kind, outcome string) float64 {
	t.Helper()
	return histogram(t, server, name, kind, outcome).GetSampleSum()
}

func histogramCount(t *testing.T, server *Server, name, kind, outcome string) uint64 {
	t.Helper()
	return histogram(t, server, name, kind, outcome).GetSampleCount()
}

func TestPresenceAndSubscriptionsShareOneBudget(t *testing.T) {
	f := newSchedulerFixture(t, config.Config{PresenceWorkers: 2, CommandQueueItems: 4, CommandQueueBytes: 8192, ConnectionCommandItems: 2, ConnectionCommandBytes: 8192})
	socket := f.socket(t, "shared-socket")
	mustEnqueue(t, socket, presenceFrame("socket-watch"))
	f.commands.awaitStart(t, "socket-watch")
	if err := socket.enqueueCommand(subscribeFrame(), 100); !errors.Is(err, errCommandCapacity) {
		t.Fatalf("subscribe beside a presence watch on a full socket subscription budget = %v, want capacity error", err)
	}
	mustEnqueue(t, f.socket(t, "shared-gateway"), presenceFrame("gateway-watch"))
	f.commands.awaitStart(t, "gateway-watch")
	if err := f.socket(t, "shared-third").enqueueCommand(subscribeFrame(), 100); !errors.Is(err, errCommandCapacity) {
		t.Fatalf("subscribe beside presence watches on a full gateway subscription budget = %v, want capacity error", err)
	}
	if err := f.socket(t, "shared-fourth").enqueueCommand(presenceFrame("overflow-watch"), 100); !errors.Is(err, errCommandCapacity) {
		t.Fatalf("presence watch on a full gateway subscription budget = %v, want capacity error", err)
	}
	f.commands.release("socket-watch", "gateway-watch")
	eventually(t, "released capacity", func() bool { items, _, _ := commandUsage(f.server); return items == 0 })
	mustEnqueue(t, f.socket(t, "shared-after"), subscribeFrame())
	f.commands.awaitStart(t, "subscribe:"+raceChatID)
	f.commands.release("subscribe:" + raceChatID)
}

func TestPresenceAndSubscriptionsShareOneByteBudget(t *testing.T) {
	f := newSchedulerFixture(t, config.Config{PresenceWorkers: 3, CommandQueueItems: 64, CommandQueueBytes: 1000, ConnectionCommandItems: 16, ConnectionCommandBytes: 400})
	socket := f.socket(t, "byte-socket")
	if err := socket.enqueueCommand(presenceFrame("socket-bytes"), 150); err != nil {
		t.Fatal(err)
	}
	f.commands.awaitStart(t, "socket-bytes")
	if err := socket.enqueueCommand(subscribeFrame(), 100); !errors.Is(err, errCommandCapacity) {
		t.Fatalf("subscribe beside a presence watch past the socket's subscription bytes = %v, want capacity error", err)
	}
	for i, name := range []string{"gateway-bytes-1", "gateway-bytes-2"} {
		if err := f.socket(t, name).enqueueCommand(presenceFrame(name), 150); err != nil {
			t.Fatalf("presence watch %d within the gateway's subscription bytes = %v", i, err)
		}
		f.commands.awaitStart(t, name)
	}
	if err := f.socket(t, "byte-last").enqueueCommand(subscribeFrame(), 100); !errors.Is(err, errCommandCapacity) {
		t.Fatalf("subscribe beside presence watches past the gateway's subscription bytes = %v, want capacity error", err)
	}
	f.commands.release("socket-bytes", "gateway-bytes-1", "gateway-bytes-2")
	eventually(t, "released bytes", func() bool { _, bytes, _ := commandUsage(f.server); return bytes == 0 })
}
