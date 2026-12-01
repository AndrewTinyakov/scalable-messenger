package socket

import (
	"context"
	"testing"
	"time"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"messenger/ws/internal/config"
	"messenger/ws/internal/protocol"
	"messenger/ws/internal/ticket"
)

func TestDependencyFailureCountsSendAdmissionWithoutChangingWire(t *testing.T) {
	dependencies := testDependencies(&sessionRooms{})
	dependencies.SendLimiter = sendLimiterFunc(func(context.Context, string) (bool, error) {
		return false, status.Error(codes.DeadlineExceeded, "unbounded dependency details")
	})
	dependencies.Publisher = publisherFunc(func(context.Context, protocol.SendCommand) error {
		t.Error("send reached the publisher after admission failed")
		return nil
	})
	server := newTestServer(t, config.Config{MaxGroupAuths: 1, QueueItems: 8, QueueBytes: 4096, ConfirmTimeout: time.Second}, dependencies)
	connection := newConnection(server, nil, ticket.Identity{UserID: sessionTestUser})
	t.Cleanup(connection.Close)
	assertDependencyFailures(t, server, "send", "send_admission", 0)
	if err := connection.enqueueCommand(protocol.Frame{Type: protocol.FrameSend, ChatID: raceChatID, RequestID: secondRaceChatID, Body: "hello"}, 100); err != nil {
		t.Fatal(err)
	}
	select {
	case output := <-connection.out:
		event := output.frame.Event()
		if event.Type != protocol.EventError || event.Code != protocol.ErrorDependencyUnavailable || event.RequestID != secondRaceChatID {
			t.Fatalf("unexpected error frame: %s", output.frame.Payload())
		}
	case <-time.After(time.Second):
		t.Fatal("command worker did not emit an error")
	}

	assertDependencyFailures(t, server, "send", "send_admission", 1)
}

func TestExpiredUnsubscribeRetainsItsOperationInDependencyMetric(t *testing.T) {
	server := newTestServer(t, config.Config{MaxGroupAuths: 1, QueueItems: 8, QueueBytes: 4096}, testDependencies(&sessionRooms{}))
	connection := newConnection(server, nil, ticket.Identity{UserID: sessionTestUser})
	t.Cleanup(connection.Close)
	assertDependencyFailures(t, server, "unsubscribe", "command_queue", 0)

	now := time.Now()
	server.commands.pools[commandSubscription].execute(connection, queuedCommand{
		frame: protocol.Frame{Type: protocol.FrameUnsubscribe, ChatID: raceChatID}, admitted: now.Add(-time.Second), deadline: now,
	}, now)
	select {
	case output := <-connection.out:
		if event := output.frame.Event(); event.Type != protocol.EventError || event.Code != protocol.ErrorDependencyUnavailable {
			t.Fatalf("unexpected error frame: %s", output.frame.Payload())
		}
	case <-time.After(time.Second):
		t.Fatal("command worker did not emit an error")
	}
	assertDependencyFailures(t, server, "unsubscribe", "command_queue", 1)
}

func assertDependencyFailures(t *testing.T, server *Server, operation, stage string, want float64) {
	t.Helper()
	families, err := server.registry.Gather()
	if err != nil {
		t.Fatal(err)
	}
	total, observed := 0.0, -1.0
	for _, family := range families {
		if family.GetName() != "messenger_ws_dependency_failures_total" {
			continue
		}
		for _, metric := range family.Metric {
			labels := map[string]string{}
			for _, label := range metric.Label {
				labels[label.GetName()] = label.GetValue()
			}
			value := metric.Counter.GetValue()
			total += value
			if len(labels) == 3 && labels["operation"] == operation && labels["stage"] == stage && labels["reason"] == "deadline_exceeded" {
				observed = value
			}
		}
	}
	if observed != want || total != want {
		t.Fatalf("dependency failures at %s/%s = %v, total = %v, want %v", operation, stage, observed, total, want)
	}
}
