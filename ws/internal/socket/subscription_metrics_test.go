package socket

import (
	"context"
	"errors"
	"maps"
	"testing"
	"time"

	dto "github.com/prometheus/client_model/go"

	"messenger/ws/internal/monitoring"
	"messenger/ws/internal/protocol"
	"messenger/ws/internal/roomname"
)

const subscriptionRefusalsMetric = "messenger_ws_subscription_refusals_total"
const groupAuthorizationBudgetMetric = "messenger_ws_group_authorization_budget_seconds"

func TestSubscribeManyRefusalMetrics(t *testing.T) {
	for _, test := range []struct {
		reason  string
		wantErr error
		calls   int
		joins   int
	}{
		{reason: "user_limit", wantErr: errRateLimited},
		{reason: "auth_slots", wantErr: errRateLimited},
		{reason: "final_auth_slots", wantErr: errRateLimited, calls: 1, joins: 1},
		{reason: "room_limit", wantErr: errRoomLimit},
	} {
		t.Run(test.reason, func(t *testing.T) {
			rooms := &pendingBatchRooms{}
			authorizer := &pendingBatchAuthorizer{}
			connection := newRaceConnection(t, rooms, nil, func(server *Server) {
				server.groupAuth = authorizer
				server.authSlots = newAuthorizationSlots(1, server.metrics)
				if test.reason == "user_limit" {
					server.subscribeLimiter = &rejectingSubscribeLimiter{}
				}
				if test.reason == "room_limit" {
					server.config.MaxRoomsPerConnection = 1
				}
			})
			holdSlot := func() {
				release, acquired := connection.server.authSlots.trySubscription(monitoring.AuthorizationPathSubscribe)
				if !acquired {
					t.Fatal("expected an available group authorization slot")
				}
				t.Cleanup(release)
			}
			if test.reason == "auth_slots" {
				holdSlot()
			}
			if test.reason == "final_auth_slots" {
				rooms.onJoin = func(context.Context, pendingJoin) error {
					holdSlot()
					return nil
				}
			}
			items := pendingBatchItems()
			if test.reason != "room_limit" {
				items = items[:1]
			}
			frame := protocol.Frame{Type: protocol.FrameSubscribeMany, Subscriptions: items}

			if err := connection.handle(frame); !errors.Is(err, test.wantErr) {
				t.Fatalf("subscription error = %v, want %v", err, test.wantErr)
			}
			if authorizer.calls != test.calls || len(rooms.joins) != test.joins {
				t.Fatalf("authorization calls = %d, joins = %d, want %d and %d", authorizer.calls, len(rooms.joins), test.calls, test.joins)
			}
			assertNoPendingFeeds(t, connection, rooms)

			want := map[string]float64{"user_limit": 0, "auth_slots": 0, "final_auth_slots": 0, "room_limit": 0}
			want[test.reason] = 1
			got := make(map[string]float64)
			for _, metric := range subscriptionMetric(t, connection.server, subscriptionRefusalsMetric) {
				labels := metric.GetLabel()
				if len(labels) != 1 || labels[0].GetName() != "reason" {
					t.Fatalf("refusal labels = %v, want reason", labels)
				}
				got[labels[0].GetValue()] = metric.GetCounter().GetValue()
			}
			if !maps.Equal(got, want) {
				t.Fatalf("refusal counts = %v, want %v", got, want)
			}

			var rpcStarts uint64
			for _, metric := range subscriptionMetric(t, connection.server, groupAuthorizationBudgetMetric) {
				rpcStarts += metric.GetHistogram().GetSampleCount()
			}
			if rpcStarts != uint64(test.calls) {
				t.Fatalf("recorded RPC starts = %d, want %d", rpcStarts, test.calls)
			}
		})
	}
}

func TestGroupAuthorizationBudgetAtRPCStart(t *testing.T) {
	for _, test := range []struct {
		kind protocol.FrameType
		mode subscriptionMode
	}{
		{kind: protocol.FrameSubscribe, mode: singleSubscription},
		{kind: protocol.FrameSubscribeMany, mode: batchSubscription},
	} {
		t.Run(string(test.kind), func(t *testing.T) {
			var connection *Connection
			phase := "initial"
			limit := 8 * time.Second
			var effectiveDeadline time.Time
			rooms := &raceRooms{onJoin: func() {
				phase = "final"
				limit = 4 * time.Second
				effectiveDeadline = time.Now().Add(limit)
				connection.authorizeUntil(effectiveDeadline)
			}}
			calls := 0
			authorize := groupAuthorizerFunc(func(ctx context.Context, _, chatID string) (string, error) {
				calls++
				deadline, ok := ctx.Deadline()
				if !ok || !deadline.Equal(effectiveDeadline) {
					t.Fatalf("%s RPC deadline = %v, want %v", phase, deadline, effectiveDeadline)
				}
				remainingAtStart := time.Until(deadline).Seconds()
				for _, metric := range subscriptionMetric(t, connection.server, groupAuthorizationBudgetMetric) {
					labels := metric.GetLabel()
					if len(labels) != 2 || labels[0].GetName() != "kind" || labels[1].GetName() != "phase" {
						t.Fatalf("budget labels = %v, want kind and phase", labels)
					}
					if labels[0].GetValue() != string(test.kind) || labels[1].GetValue() != phase {
						continue
					}
					histogram := metric.GetHistogram()
					budget := histogram.GetSampleSum()
					if histogram.GetSampleCount() != 1 || budget < remainingAtStart || budget > limit.Seconds() {
						t.Fatalf("%s budget = %fs from %d observations, want one in [%f, %f]s", phase, budget, histogram.GetSampleCount(), remainingAtStart, limit.Seconds())
					}
					return roomname.Group(chatID), nil
				}
				t.Fatalf("%s budget was absent at RPC start", phase)
				return "", nil
			})
			connection = newRaceConnection(t, rooms, authorize, func(server *Server) {
				server.config.APITimeout = 10 * time.Second
			})
			effectiveDeadline = time.Now().Add(limit)
			base, cancel := context.WithDeadline(connection.ctx, effectiveDeadline)
			defer cancel()

			if err := connection.subscriptions.subscribeContext(base, pendingBatchItems()[:1], test.mode); err != nil {
				t.Fatal(err)
			}
			if calls != 2 {
				t.Fatalf("authorization calls = %d, want 2", calls)
			}
		})
	}
}

func subscriptionMetric(t *testing.T, server *Server, name string) []*dto.Metric {
	t.Helper()
	families, err := server.registry.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, family := range families {
		if family.GetName() == name {
			return family.GetMetric()
		}
	}
	t.Fatalf("metric %s is absent", name)
	return nil
}
