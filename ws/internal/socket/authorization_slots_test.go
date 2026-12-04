package socket

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	dto "github.com/prometheus/client_model/go"

	"messenger/ws/internal/config"
	"messenger/ws/internal/grpcauth"
	"messenger/ws/internal/latest"
	"messenger/ws/internal/monitoring"
	"messenger/ws/internal/roomname"
	"messenger/ws/internal/ticket"
)

const (
	authorizationSlotsHeldMetric = "messenger_ws_authorization_slots_held"
	authorizationSlotHoldMetric  = "messenger_ws_authorization_slot_hold_seconds"
	latestSlotWaitMetric         = "messenger_ws_latest_authorization_slot_wait_seconds"
)

func TestLatestAuthorizationLeavesAReservedShareForChatSubscriptions(t *testing.T) {
	for _, test := range []struct{ limit, latest int }{
		{limit: 1, latest: 1},
		{limit: 2, latest: 1},
		{limit: 3, latest: 2},
		{limit: 4, latest: 3},
		{limit: 8, latest: 6},
		{limit: 12, latest: 9},
		{limit: 16, latest: 12},
		{limit: 64, latest: 48},
	} {
		if got := test.limit - reservedSubscriptionSlots(test.limit); got != test.latest {
			t.Errorf("latest share of %d slots = %d, want %d", test.limit, got, test.latest)
		}
	}
}

func TestChatSubscriptionCompletesBothChecksWhileSidebarFillsItsQuota(t *testing.T) {
	for _, mode := range []subscriptionMode{singleSubscription, batchSubscription} {
		t.Run(map[subscriptionMode]string{singleSubscription: "subscribe", batchSubscription: "subscribe_many"}[mode], func(t *testing.T) {
			connection, rooms, calls := newReservedSlotConnection(t, nil)
			slots := connection.server.authSlots
			defer saturateLatest(t, slots)()

			if err := connection.subscriptions.subscribeContext(connection.ctx, pendingBatchItems()[:1], mode); err != nil {
				t.Fatalf("subscription beside a full sidebar quota = %v", err)
			}
			if calls.Load() != 2 || len(rooms.joins) != 1 || connection.subscriptions.room(raceChatID) != roomname.Group(raceChatID) {
				t.Fatalf("authorization calls=%d joins=%d room=%q, want 2 checks and one active group", calls.Load(), len(rooms.joins), connection.subscriptions.room(raceChatID))
			}
			assertSlotHolders(t, connection.server, map[string]float64{"latest": 12})
		})
	}
}

func TestReservedSlotsKeepTotalAuthorizationWithinTheLimit(t *testing.T) {
	connection, _, _ := newReservedSlotConnection(t, nil)
	slots := connection.server.authSlots
	defer saturateLatest(t, slots)()

	var releases []func()
	for range 4 {
		release, acquired := slots.trySubscription(monitoring.AuthorizationPathSubscribe)
		if !acquired {
			t.Fatal("reserved subscription slot was unavailable")
		}
		releases = append(releases, release)
	}
	if _, acquired := slots.trySubscription(monitoring.AuthorizationPathSubscribe); acquired {
		t.Fatal("subscription exceeded the gateway authorization limit")
	}
	assertSlotHolders(t, connection.server, map[string]float64{"latest": 12, "subscribe": 4})
	for _, release := range releases {
		release()
	}
	assertLatestWaits(t, connection.server, map[string]float64{"acquired": 12, "expired": 1})
}

func TestSubscriptionFinalDenialBesideFullSidebarQuotaFailsClosed(t *testing.T) {
	for _, mode := range []subscriptionMode{singleSubscription, batchSubscription} {
		t.Run(map[subscriptionMode]string{singleSubscription: "subscribe", batchSubscription: "subscribe_many"}[mode], func(t *testing.T) {
			deny := func(call int64) bool { return call == 2 }
			connection, rooms, calls := newReservedSlotConnection(t, deny)
			slots := connection.server.authSlots
			defer saturateLatest(t, slots)()

			if err := connection.subscriptions.subscribeContext(connection.ctx, pendingBatchItems()[:1], mode); !errors.Is(err, grpcauth.ErrUnauthorized) {
				t.Fatalf("final denial = %v, want unauthorized", err)
			}
			if calls.Load() != 2 || len(rooms.joins) != 1 || len(connection.out) != 0 {
				t.Fatalf("calls=%d joins=%d queued=%d, want both checks, one attached feed and nothing delivered", calls.Load(), len(rooms.joins), len(connection.out))
			}
			assertNoPendingFeeds(t, connection, rooms)
			assertSlotHolders(t, connection.server, map[string]float64{"latest": 12})
			for range 4 {
				release, acquired := slots.trySubscription(monitoring.AuthorizationPathSubscribe)
				if !acquired {
					t.Fatal("denied subscription kept a reserved slot")
				}
				defer release()
			}
		})
	}
}

func TestSidebarProgressesAfterReleaseAndCancelledWaits(t *testing.T) {
	connection, _, _ := newReservedSlotConnection(t, nil)
	slots := connection.server.authSlots
	releaseSidebar := fillLatestQuota(t, slots, 11)
	defer releaseSidebar()
	var subscriptions []func()
	for range 5 {
		release, acquired := slots.trySubscription(monitoring.AuthorizationPathSubscribeManyInitial)
		if !acquired {
			t.Fatal("subscription could not use an idle sidebar slot")
		}
		subscriptions = append(subscriptions, release)
	}

	cancelled, cancel := context.WithCancel(context.Background())
	waiting := make(chan error, 1)
	go func() {
		_, err := slots.awaitLatest(cancelled)
		waiting <- err
	}()
	waitForLatestToken(t, slots, 12)
	cancel()
	if err := receive(t, waiting, "the cancelled sidebar wait"); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled sidebar wait = %v", err)
	}

	acquired := make(chan func(), 1)
	go func() {
		release, err := slots.awaitLatest(context.Background())
		if err == nil {
			acquired <- release
		}
	}()
	waitForLatestToken(t, slots, 12)
	subscriptions[0]()
	receive(t, acquired, "a sidebar slot after a subscription released one")()
	for _, release := range subscriptions[1:] {
		release()
	}

	assertSlotHolders(t, connection.server, map[string]float64{"latest": 11})
	assertLatestWaits(t, connection.server, map[string]float64{"acquired": 12, "cancelled": 1})
	assertSlotHoldCounts(t, connection.server, map[string]float64{"latest": 1, "subscribe_many_initial": 5})
}

func TestAuthorizationSlotsStayWithinBothLimitsUnderContention(t *testing.T) {
	registry := prometheus.NewRegistry()
	slots := newAuthorizationSlots(16, monitoring.New(registry))
	var total, latest, peakTotal, peakLatest atomic.Int64
	enter := func(counter, peak *atomic.Int64) {
		now := counter.Add(1)
		for current := peak.Load(); now > current && !peak.CompareAndSwap(current, now); current = peak.Load() {
		}
	}
	var wg sync.WaitGroup
	for worker := range 48 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 200 {
				if worker%2 == 0 {
					release, err := slots.awaitLatest(context.Background())
					if err != nil {
						t.Error(err)
						return
					}
					enter(&latest, &peakLatest)
					enter(&total, &peakTotal)
					total.Add(-1)
					latest.Add(-1)
					release()
					continue
				}
				if release, acquired := slots.trySubscription(monitoring.AuthorizationPathSubscribe); acquired {
					enter(&total, &peakTotal)
					total.Add(-1)
					release()
				}
			}
		}()
	}
	wg.Wait()
	if peakTotal.Load() > 16 || peakLatest.Load() > 12 {
		t.Fatalf("peak holders total=%d latest=%d, want at most 16 and 12", peakTotal.Load(), peakLatest.Load())
	}
}

func newReservedSlotConnection(t *testing.T, deny func(int64) bool) (*Connection, *pendingBatchRooms, *atomic.Int64) {
	t.Helper()
	rooms := &pendingBatchRooms{}
	calls := &atomic.Int64{}
	authorize := groupAuthorizerFunc(func(_ context.Context, _, chatID string) (string, error) {
		if call := calls.Add(1); deny != nil && deny(call) {
			return "", grpcauth.ErrUnauthorized
		}
		return roomname.Group(chatID), nil
	})
	connection := newRaceConnection(t, rooms, authorize, func(server *Server) {
		server.authSlots = newAuthorizationSlots(16, server.metrics)
		server.config.MaxGroupAuths = 16
	})
	return connection, rooms, calls
}

func fillLatestQuota(t *testing.T, slots *authorizationSlots, count int) func() {
	t.Helper()
	releases := make([]func(), 0, count)
	for range count {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		release, err := slots.awaitLatest(ctx)
		cancel()
		if err != nil {
			t.Fatalf("sidebar authorization %d of %d = %v", len(releases)+1, count, err)
		}
		releases = append(releases, release)
	}
	return func() {
		for _, release := range releases {
			release()
		}
	}
}

func saturateLatest(t *testing.T, slots *authorizationSlots) func() {
	t.Helper()
	release := fillLatestQuota(t, slots, 12)
	if extra, err := awaitLatestBriefly(slots); !errors.Is(err, context.DeadlineExceeded) {
		if extra != nil {
			extra()
		}
		release()
		t.Fatalf("thirteenth sidebar authorization of 16 slots = %v, want a wait that expires", err)
	}
	return release
}

func awaitLatestBriefly(slots *authorizationSlots) (func(), error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	return slots.awaitLatest(ctx)
}

func waitForLatestToken(t *testing.T, slots *authorizationSlots, held int) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for len(slots.latest) != held {
		if time.Now().After(deadline) {
			t.Fatalf("sidebar tokens = %d, want %d", len(slots.latest), held)
		}
		time.Sleep(time.Millisecond)
	}
}

var (
	authorizationPathLabels = []string{"subscribe", "subscribe_many_initial", "subscribe_many_final", "latest"}
	latestWaitLabels        = []string{"acquired", "expired", "cancelled"}
)

func assertSlotHolders(t *testing.T, server *Server, want map[string]float64) {
	t.Helper()
	assertMetricSeries(t, server, authorizationSlotsHeldMetric, authorizationPathLabels, want, func(metric *dto.Metric) float64 {
		return metric.GetGauge().GetValue()
	})
}

func assertSlotHoldCounts(t *testing.T, server *Server, want map[string]float64) {
	t.Helper()
	assertMetricSeries(t, server, authorizationSlotHoldMetric, authorizationPathLabels, want, func(metric *dto.Metric) float64 {
		return float64(metric.GetHistogram().GetSampleCount())
	})
}

func assertLatestWaits(t *testing.T, server *Server, want map[string]float64) {
	t.Helper()
	assertMetricSeries(t, server, latestSlotWaitMetric, latestWaitLabels, want, func(metric *dto.Metric) float64 {
		return float64(metric.GetHistogram().GetSampleCount())
	})
}

func assertMetricSeries(t *testing.T, server *Server, name string, labels []string, want map[string]float64, value func(*dto.Metric) float64) {
	t.Helper()
	expected := make(map[string]float64, len(labels))
	for _, label := range labels {
		expected[label] = want[label]
	}
	got := make(map[string]float64)
	for _, metric := range subscriptionMetric(t, server, name) {
		got[metric.GetLabel()[0].GetValue()] = value(metric)
	}
	if !maps.Equal(got, expected) {
		t.Errorf("%s = %v, want %v", name, got, expected)
	}
}

func TestSidebarWaitWithAnEndedContextNeverTakesIdleSlots(t *testing.T) {
	for _, test := range []struct {
		result string
		want   error
		ended  func() context.Context
	}{
		{result: "cancelled", want: context.Canceled, ended: func() context.Context {
			ctx, cancel := context.WithCancel(context.Background())
			cancel()
			return ctx
		}},
		{result: "expired", want: context.DeadlineExceeded, ended: func() context.Context {
			ctx, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
			t.Cleanup(cancel)
			return ctx
		}},
	} {
		t.Run(test.result, func(t *testing.T) {
			connection, _, _ := newReservedSlotConnection(t, nil)
			slots := connection.server.authSlots
			for range 200 {
				if release, err := slots.awaitLatest(test.ended()); !errors.Is(err, test.want) || release != nil {
					t.Fatalf("sidebar wait with an ended context = %v, want %v and no slot", err, test.want)
				}
			}
			if len(slots.all) != 0 || len(slots.latest) != 0 {
				t.Fatalf("ended waits left slots=%d sidebar tokens=%d", len(slots.all), len(slots.latest))
			}
			assertSlotHolders(t, connection.server, map[string]float64{})
			assertLatestWaits(t, connection.server, map[string]float64{test.result: 200})
		})
	}
}

type gatedChannelAuthorizer struct {
	entered chan string
	release chan struct{}
}

func (authorizer *gatedChannelAuthorizer) AuthorizeChannels(ctx context.Context, _ string, channels []string) (map[string]bool, error) {
	authorizer.entered <- channels[0]
	select {
	case <-authorizer.release:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	allowed := make(map[string]bool, len(channels))
	for _, channel := range channels {
		allowed[channel] = true
	}
	return allowed, nil
}

func TestLatestCoordinatorLeavesReservedSlotsForASubscriptionAndThenProgresses(t *testing.T) {
	const sockets = 8
	channels := &gatedChannelAuthorizer{entered: make(chan string, sockets), release: make(chan struct{})}
	feeds := &latestTestDependencies{
		feeds: make(map[string]*latestTestFeed), denied: make(map[string]bool), requests: make(chan []string, sockets),
		started: make(chan string, sockets), stopped: make(chan string, sockets), feedError: make(chan error, 1),
	}
	groupCalls := &atomic.Int64{}
	dependencies := testDependencies(&pendingBatchRooms{})
	dependencies.ChannelAuthorizer, dependencies.LatestSource = channels, feeds
	dependencies.GroupAuthorizer = groupAuthorizerFunc(func(_ context.Context, _, chatID string) (string, error) {
		groupCalls.Add(1)
		return roomname.Group(chatID), nil
	})
	server := newTestServer(t, config.Config{
		MaxGroupAuths: sockets, QueueItems: 32, QueueBytes: 65536, PendingACKLimit: 8, MaxRoomsPerConnection: 200,
		SubscribeRate: 10, SubscribeWindow: time.Second, ACKTimeout: time.Second, APITimeout: 10 * time.Second,
		WriteTimeout: time.Second, PingInterval: time.Hour, GroupLease: time.Minute,
		LatestNamespaces: []string{"group"}, LatestTick: 10 * time.Millisecond, LatestMinWindow: 250 * time.Millisecond,
	}, dependencies)

	for i := range sockets {
		channel, _ := latestTestChannel(i)
		watcher := latestTestConnection(t, server, fmt.Sprintf("01BX5ZZKBKACTAV9WEVGEMMV%02d", i))
		if err := watcher.watchLatest(context.Background(), watchFrame(250, channel)); err != nil {
			t.Fatal(err)
		}
	}
	for range 6 {
		receive(t, channels.entered, "a sidebar authorization holding a slot")
	}
	assertNoSidebarEntry := func() {
		t.Helper()
		select {
		case channel := <-channels.entered:
			t.Fatalf("sidebar authorization for %s exceeded its share of %d slots", channel, sockets)
		case <-time.After(200 * time.Millisecond):
		}
	}
	assertNoSidebarEntry()

	subscriber := newConnection(server, nil, ticket.Identity{UserID: raceChatID})
	t.Cleanup(subscriber.Close)
	if err := subscriber.subscriptions.subscribeContext(subscriber.ctx, pendingBatchItems()[:1], batchSubscription); err != nil {
		t.Fatalf("subscription beside the coordinator's full sidebar share = %v", err)
	}
	if groupCalls.Load() != 2 || subscriber.subscriptions.room(raceChatID) != roomname.Group(raceChatID) {
		t.Fatalf("group authorization calls=%d room=%q, want both checks and an active group", groupCalls.Load(), subscriber.subscriptions.room(raceChatID))
	}
	assertNoSidebarEntry()

	close(channels.release)
	for range 2 {
		receive(t, channels.entered, "a waiting sidebar authorization after slots were released")
	}
	deadline := time.Now().Add(2 * time.Second)
	for server.latest.engine.Counts().Active != sockets {
		if time.Now().After(deadline) {
			t.Fatalf("latest counts = %+v, want %d active", server.latest.engine.Counts(), sockets)
		}
		time.Sleep(5 * time.Millisecond)
	}
	assertSlotHolders(t, server, map[string]float64{})
}

func TestLatestSlotWaitThatExpiresRetriesInsteadOfDenying(t *testing.T) {
	feeds := &latestTestDependencies{
		feeds: make(map[string]*latestTestFeed), denied: make(map[string]bool), requests: make(chan []string, 16),
		started: make(chan string, 16), stopped: make(chan string, 16), feedError: make(chan error, 1),
	}
	dependencies := testDependencies(&sessionRooms{})
	dependencies.ChannelAuthorizer, dependencies.LatestSource = feeds, feeds
	server := newTestServer(t, config.Config{
		MaxGroupAuths: 4, QueueItems: 32, QueueBytes: 65536, APITimeout: 150 * time.Millisecond, WriteTimeout: time.Second,
		PingInterval: time.Hour, LatestNamespaces: []string{"group"}, LatestTick: 10 * time.Millisecond, LatestMinWindow: 250 * time.Millisecond,
	}, dependencies)
	releaseSidebar := fillLatestQuota(t, server.authSlots, 3)
	released := false
	defer func() {
		if !released {
			releaseSidebar()
		}
	}()

	channel, _ := latestTestChannel(1)
	watcher := latestTestConnection(t, server, "01BX5ZZKBKACTAV9WEVGEMMVS0")
	if err := watcher.watchLatest(context.Background(), watchFrame(250, channel)); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for latestOutcome(t, server, "auth_retry") == 0 {
		if time.Now().After(deadline) {
			t.Fatal("expired sidebar slot wait was not retried")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if counts := server.latest.engine.Counts(); counts.Of(latest.StatePending) != 1 || len(watcher.out) != 0 {
		t.Fatalf("after an expired slot wait counts=%+v queued frames=%d, want one pending watch and no unsubscribe", counts, len(watcher.out))
	}
	if expired := latestWaitCount(t, server, "expired"); expired == 0 {
		t.Fatal("expired sidebar slot wait was not recorded")
	}

	releaseSidebar()
	released = true
	if channels := receive(t, feeds.requests, "sidebar authorization after slots were released"); len(channels) != 1 || channels[0] != channel {
		t.Fatalf("authorized channels = %v", channels)
	}
	for server.latest.engine.Counts().Active != 1 {
		if time.Now().After(deadline) {
			t.Fatalf("latest counts = %+v, want the retried watch active", server.latest.engine.Counts())
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func latestOutcome(t *testing.T, server *Server, outcome string) float64 {
	t.Helper()
	for _, metric := range subscriptionMetric(t, server, "messenger_ws_latest_total") {
		if metric.GetLabel()[0].GetValue() == outcome {
			return metric.GetCounter().GetValue()
		}
	}
	return 0
}

func latestWaitCount(t *testing.T, server *Server, result string) uint64 {
	t.Helper()
	for _, metric := range subscriptionMetric(t, server, latestSlotWaitMetric) {
		if metric.GetLabel()[0].GetValue() == result {
			return metric.GetHistogram().GetSampleCount()
		}
	}
	return 0
}
