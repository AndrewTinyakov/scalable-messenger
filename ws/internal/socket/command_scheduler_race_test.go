package socket

import (
	"context"
	"fmt"
	"math/rand/v2"
	"sync"
	"testing"
	"time"

	dto "github.com/prometheus/client_model/go"

	"messenger/ws/internal/config"
	"messenger/ws/internal/presence"
	"messenger/ws/internal/protocol"
	"messenger/ws/internal/ticket"
)

type jitteredCommands struct {
	serverTestDependencies
}

func (jitteredCommands) pause(ctx context.Context) error {
	timer := time.NewTimer(time.Duration(rand.IntN(300)) * time.Microsecond)
	defer timer.Stop()
	select {
	case <-timer.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (j jitteredCommands) Publish(ctx context.Context, _ protocol.SendCommand) error {
	return j.pause(ctx)
}

func (j jitteredCommands) PublishBatch(ctx context.Context, _ protocol.SendBatchCommand) error {
	return j.pause(ctx)
}

func (j jitteredCommands) Watch(ctx context.Context, _ presence.Watcher, _, _ []string, _ bool) error {
	return j.pause(ctx)
}

func TestSchedulerChurnReleasesEveryCharge(t *testing.T) {
	dependencies := testDependencies(&raceRooms{})
	dependencies.Publisher, dependencies.Watchers = jitteredCommands{}, jitteredCommands{}
	server := newTestServer(t, config.Config{
		MaxGroupAuths: 8, QueueItems: 64, QueueBytes: 65536, APITimeout: time.Second, ConfirmTimeout: time.Second,
		SendWorkers: 3, SubscriptionWorkers: 2, CommandQueueItems: 24, CommandQueueBytes: 4096, ConnectionCommandItems: 4, ConnectionCommandBytes: 1024,
	}, dependencies)
	frames := []protocol.Frame{
		{Type: protocol.FrameSend, ChatID: raceChatID, RequestID: raceChatID, Body: "hello"},
		{Type: protocol.FrameWatchPresence, Add: []string{raceChatID}},
		{Type: protocol.FrameUnsubscribe, ChatID: raceChatID},
	}
	var churn sync.WaitGroup
	for worker := range 16 {
		churn.Add(1)
		go func() {
			defer churn.Done()
			for round := range 40 {
				user := fmt.Sprintf("churn-%d-%d", worker, round)
				connection := newConnection(server, nil, ticket.Identity{UserID: user, SessionID: user})
				connection.startPresence()
				for range rand.IntN(8) {
					_ = connection.enqueueCommand(frames[rand.IntN(len(frames))], 1+rand.IntN(200))
					connection.reportActivity(rand.IntN(2) == 0, rand.IntN(2) == 0)
				}
				if rand.IntN(2) == 0 {
					time.Sleep(time.Duration(rand.IntN(500)) * time.Microsecond)
				}
				connection.Close()
			}
		}()
	}
	var ticks sync.WaitGroup
	stop := make(chan struct{})
	ticks.Add(1)
	go func() {
		defer ticks.Done()
		for {
			select {
			case <-stop:
				return
			default:
				server.activity.applyPending()
			}
		}
	}()
	churn.Wait()
	close(stop)
	ticks.Wait()
	eventually(t, "every command charge to be refunded", func() bool {
		items, bytes, ready := commandUsage(server)
		return items == 0 && bytes == 0 && ready == 0
	})
	for name, gauge := range map[string]interface{ Write(*dto.Metric) error }{"items": server.metrics.CommandItems, "bytes": server.metrics.CommandBytes} {
		var metric dto.Metric
		if err := gauge.Write(&metric); err != nil {
			t.Fatal(err)
		}
		if value := metric.GetGauge().GetValue(); value != 0 {
			t.Fatalf("command %s gauge=%g after churn", name, value)
		}
	}
}
