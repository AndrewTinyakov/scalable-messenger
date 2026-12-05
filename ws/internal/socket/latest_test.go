package socket

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"messenger/ws/internal/config"
	"messenger/ws/internal/grpcauth"
	"messenger/ws/internal/latest"
	"messenger/ws/internal/protocol"
	"messenger/ws/internal/ticket"
)

type latestTestFeed struct {
	updates chan latest.Update
	ready   chan struct{}
}

type latestTestDependencies struct {
	serverTestDependencies
	mu        sync.Mutex
	feeds     map[string]*latestTestFeed
	denied    map[string]bool
	authErr   error
	requests  chan []string
	started   chan string
	stopped   chan string
	feedError chan error
}

func (d *latestTestDependencies) feed(room string) *latestTestFeed {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.feeds[room] == nil {
		d.feeds[room] = &latestTestFeed{updates: make(chan latest.Update, 16), ready: make(chan struct{}, 4)}
	}
	return d.feeds[room]
}

func (d *latestTestDependencies) RunLatest(ctx context.Context, room string, ready func(latest.Cursor), consume func(latest.Update)) error {
	feed := d.feed(room)
	d.started <- room
	defer func() { d.stopped <- room }()
	ready(latest.Cursor{})
	feed.ready <- struct{}{}
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case err := <-d.feedError:
			return err
		case update := <-feed.updates:
			consume(update)
		}
	}
}

func (d *latestTestDependencies) AuthorizeChannels(_ context.Context, _ string, channels []string) (map[string]bool, error) {
	d.requests <- channels
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.authErr != nil {
		return nil, d.authErr
	}
	allowed := make(map[string]bool)
	for _, channel := range channels {
		if !d.denied[channel] {
			allowed[channel] = true
		}
	}
	return allowed, nil
}

func newLatestTestServer(t *testing.T) (*Server, *latestTestDependencies) {
	t.Helper()
	d := &latestTestDependencies{
		feeds: make(map[string]*latestTestFeed), denied: make(map[string]bool), requests: make(chan []string, 16),
		started: make(chan string, 16), stopped: make(chan string, 16), feedError: make(chan error, 1),
	}
	dependencies := testDependencies(&sessionRooms{})
	dependencies.ChannelAuthorizer, dependencies.LatestSource = d, d
	s := newTestServer(t, config.Config{
		MaxGroupAuths: 8, QueueItems: 32, QueueBytes: 65536, APITimeout: time.Second, WriteTimeout: time.Second, PingInterval: time.Hour,
		LatestNamespaces: []string{"group"}, LatestTick: 10 * time.Millisecond, LatestMinWindow: 250 * time.Millisecond,
	}, dependencies)
	return s, d
}

func latestTestConnection(t *testing.T, s *Server, user string) *Connection {
	t.Helper()
	c := newConnection(s, nil, ticket.Identity{UserID: user, SessionID: strings.Repeat("b", 64)})
	t.Cleanup(c.Close)
	return c
}

func latestTestChannel(i int) (string, string) {
	room := fmt.Sprintf("group:01ARZ3NDEKTSV4RRFFQ69G5F%02d", i)
	return room + ":latest", room
}

func receive[T any](t *testing.T, values <-chan T, what string) T {
	t.Helper()
	select {
	case value := <-values:
		return value
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for %s", what)
		var zero T
		return zero
	}
}

func nextLatestFrame(t *testing.T, c *Connection) map[string]any {
	t.Helper()
	item := receive(t, c.out, "an outbound frame")
	var frame map[string]any
	if err := json.Unmarshal(item.frame.Payload(), &frame); err != nil {
		t.Fatal(err)
	}
	return frame
}

func watchFrame(window int, channels ...string) protocol.Frame {
	return protocol.Frame{Type: protocol.FrameWatch, Version: 1, Mode: protocol.WatchLatest, Window: window, Channels: channels}
}

func TestLatestWatchAuthorizesAfterFeedReadinessAndDeliversInChannelOrder(t *testing.T) {
	s, d := newLatestTestServer(t)
	channel, room := latestTestChannel(1)
	removed, member := latestTestConnection(t, s, "01BX5ZZKBKACTAV9WEVGEMMVS0"), latestTestConnection(t, s, "01BX5ZZKBKACTAV9WEVGEMMVS1")
	for _, c := range []*Connection{removed, member} {
		if err := c.watchLatest(context.Background(), watchFrame(250, channel)); err != nil {
			t.Fatal(err)
		}
	}
	if started := receive(t, d.started, "the shared feed"); started != room {
		t.Fatalf("feed room = %q", started)
	}
	feed := d.feed(room)
	receive(t, feed.ready, "feed readiness")
	for range 2 {
		if channels := receive(t, d.requests, "authorization"); len(channels) != 1 || channels[0] != channel {
			t.Fatalf("authorized channels = %v", channels)
		}
	}
	deadline := time.Now().Add(2 * time.Second)
	for s.latest.engine.Counts().Active != 2 {
		if time.Now().After(deadline) {
			t.Fatalf("counts = %+v", s.latest.engine.Counts())
		}
		time.Sleep(5 * time.Millisecond)
	}
	d.mu.Lock()
	d.denied = map[string]bool{channel: true}
	d.mu.Unlock()
	feed.updates <- latest.Update{Epoch: "e", StreamID: "1-0", Data: []byte(`{"sequence":"1"}`)}
	feed.updates <- latest.Update{Epoch: "e", StreamID: "2-0", PreviousStreamID: "1-0", Control: latest.ControlRevoke, UserIDs: []string{removed.session.UserID}}
	feed.updates <- latest.Update{Epoch: "e", StreamID: "3-0", PreviousStreamID: "2-0", Data: []byte(`{"sequence":"2"}`)}
	first := nextLatestFrame(t, removed)
	items := first["items"].([]any)
	if first["type"] != "latest" || len(items) != 1 || items[0].(map[string]any)["data"].(map[string]any)["sequence"] != "1" {
		t.Fatalf("first frame = %v", first)
	}
	if channels := receive(t, d.requests, "the removed member's recheck"); len(channels) != 1 || channels[0] != channel {
		t.Fatalf("rechecked channels = %v", channels)
	}
	if notice := nextLatestFrame(t, removed); notice["type"] != "unsubscribed" || notice["reason"] != "revoked" || notice["channel"] != channel {
		t.Fatalf("revocation frame = %v", notice)
	}
	nextLatestFrame(t, member)
	trailing := nextLatestFrame(t, member)
	if item := trailing["items"].([]any)[0].(map[string]any); item["data"].(map[string]any)["sequence"] != "2" || item["skipped"] != float64(0) {
		t.Fatalf("member trailing frame = %v", trailing)
	}
	select {
	case extra := <-removed.out:
		t.Fatalf("revoked connection received %s", extra.frame.Payload())
	case <-time.After(400 * time.Millisecond):
	}
	member.Close()
	if stopped := receive(t, d.stopped, "feed shutdown"); stopped != room {
		t.Fatalf("stopped feed = %q", stopped)
	}
}

func TestLatestWatchRejectsUnknownNamespacesAndWindows(t *testing.T) {
	s, _ := newLatestTestServer(t)
	c := latestTestConnection(t, s, "01BX5ZZKBKACTAV9WEVGEMMVS0")
	for name, frame := range map[string]protocol.Frame{
		"namespace":   watchFrame(1000, "user:01ARZ3NDEKTSV4RRFFQ69G5FAV:latest"),
		"below floor": watchFrame(100, "group:01ARZ3NDEKTSV4RRFFQ69G5FAV:latest"),
		"above limit": watchFrame(1500, "group:01ARZ3NDEKTSV4RRFFQ69G5FAV:latest"),
	} {
		if err := c.watchLatest(context.Background(), frame); !errors.Is(err, errInvalidWatch) {
			t.Errorf("%s error = %v", name, err)
		}
	}
	many := make([]string, 101)
	for i := range many {
		many[i] = fmt.Sprintf("group:01ARZ3NDEKTSV4RRFFQ69G%04d:latest", i)
	}
	if err := c.watchLatest(context.Background(), watchFrame(1000, many...)); !errors.Is(err, errRoomLimit) {
		t.Fatalf("over-limit error = %v", err)
	}
}

func TestLatestFeedLossPausesAndDeniedReauthorizationUnsubscribes(t *testing.T) {
	s, d := newLatestTestServer(t)
	channel, room := latestTestChannel(2)
	c := latestTestConnection(t, s, "01BX5ZZKBKACTAV9WEVGEMMVS0")
	if err := c.watchLatest(context.Background(), watchFrame(250, channel)); err != nil {
		t.Fatal(err)
	}
	receive(t, d.started, "feed")
	receive(t, d.feed(room).ready, "readiness")
	receive(t, d.requests, "first authorization")
	d.mu.Lock()
	d.denied[channel] = true
	d.mu.Unlock()
	d.feedError <- errors.New("Redis feed reset")
	receive(t, d.stopped, "feed loss")
	receive(t, d.started, "feed reconnect")
	receive(t, d.feed(room).ready, "reconnected readiness")
	if channels := receive(t, d.requests, "reauthorization"); len(channels) != 1 || channels[0] != channel {
		t.Fatalf("reauthorized channels = %v", channels)
	}
	if notice := nextLatestFrame(t, c); notice["type"] != "unsubscribed" || notice["reason"] != "revoked" {
		t.Fatalf("frame after denied reauthorization = %v", notice)
	}
}

func TestLatestSessionDenialRemovesTheRequestedChannels(t *testing.T) {
	s, d := newLatestTestServer(t)
	d.authErr = grpcauth.ErrUnauthorized
	channel, room := latestTestChannel(3)
	c := latestTestConnection(t, s, "01BX5ZZKBKACTAV9WEVGEMMVS0")
	if err := c.watchLatest(context.Background(), watchFrame(1000, channel)); err != nil {
		t.Fatal(err)
	}
	receive(t, d.feed(room).ready, "readiness")
	receive(t, d.requests, "authorization")
	if notice := nextLatestFrame(t, c); notice["type"] != "unsubscribed" || notice["channel"] != channel {
		t.Fatalf("frame after session denial = %v", notice)
	}
}

func TestLatestWatchAfterCloseLeavesNoSubscription(t *testing.T) {
	s, _ := newLatestTestServer(t)
	channel, _ := latestTestChannel(4)
	c := latestTestConnection(t, s, "01BX5ZZKBKACTAV9WEVGEMMVS0")
	c.Close()
	if err := c.watchLatest(context.Background(), watchFrame(1000, channel)); err == nil {
		t.Fatal("closed connection accepted a watch")
	}
	if counts := s.latest.engine.Counts(); counts != (latest.Counts{}) {
		t.Fatalf("counts after closed watch = %+v", counts)
	}
}
