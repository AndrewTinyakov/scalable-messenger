package latest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"messenger/ws/internal/protocol"
)

type fakeRuntime struct {
	feeds    map[string]uint64
	stopped  []string
	requests []AuthRequest
}

func (r *fakeRuntime) StartFeed(channel string, feed uint64) { r.feeds[channel] = feed }
func (r *fakeRuntime) StopFeed(channel string, feed uint64) {
	if r.feeds[channel] == feed {
		delete(r.feeds, channel)
	}
	r.stopped = append(r.stopped, channel)
}
func (r *fakeRuntime) Authorize(request AuthRequest) { r.requests = append(r.requests, request) }

func (r *fakeRuntime) takeRequests() []AuthRequest {
	requests := r.requests
	r.requests = nil
	return requests
}

type countingObserver map[Outcome]int

func (o countingObserver) ObserveLatest(outcome Outcome, count int) { o[outcome] += count }

type fakeSink struct {
	user   string
	frames []*protocol.EventFrame
}

func (s *fakeSink) UserID() string                           { return s.user }
func (s *fakeSink) SessionID() string                        { return "session-" + s.user }
func (s *fakeSink) Context() context.Context                 { return context.Background() }
func (s *fakeSink) DeliverLatest(frame *protocol.EventFrame) { s.frames = append(s.frames, frame) }

type item struct {
	Channel string          `json:"channel"`
	Data    json.RawMessage `json:"data"`
	Skipped int             `json:"skipped"`
	Stale   bool            `json:"stale"`
}

type wireFrame struct {
	Type    string `json:"type"`
	Items   []item `json:"items"`
	Channel string `json:"channel"`
	Reason  string `json:"reason"`
}

func (s *fakeSink) take(t *testing.T) []wireFrame {
	t.Helper()
	frames := make([]wireFrame, 0, len(s.frames))
	for _, frame := range s.frames {
		var decoded wireFrame
		if err := json.Unmarshal(frame.Payload(), &decoded); err != nil {
			t.Fatalf("frame %s: %v", frame.Payload(), err)
		}
		if decoded.Type != string(frame.Event().Type) {
			t.Fatalf("frame type %q carries event type %q", decoded.Type, frame.Event().Type)
		}
		frames = append(frames, decoded)
	}
	s.frames = nil
	return frames
}

type harness struct {
	t        *testing.T
	engine   *Engine
	runtime  *fakeRuntime
	observer countingObserver
	now      time.Time
	streams  map[string]int
	epochs   map[string]string
}

func testConfig() Config {
	return Config{
		Tick: 50 * time.Millisecond, MinWindow: 250 * time.Millisecond, MaxWindow: time.Second, Lease: 10 * time.Minute,
		PerSubscriber: 100, PerNode: 100000, MaxDataBytes: 1024, MaxFrameBytes: 32 << 10,
		RetryMin: time.Second, RetryMax: 30 * time.Second, SweepInterval: time.Second,
	}
}

func newHarness(t *testing.T, config Config) *harness {
	t.Helper()
	runtime := &fakeRuntime{feeds: make(map[string]uint64)}
	observer := countingObserver{}
	engine, err := New(config, runtime, observer)
	if err != nil {
		t.Fatal(err)
	}
	return &harness{
		t: t, engine: engine, runtime: runtime, observer: observer,
		now:     time.Date(2026, 11, 29, 12, 0, 0, 0, time.UTC),
		streams: make(map[string]int), epochs: make(map[string]string),
	}
}

func channelName(index int) string {
	return fmt.Sprintf("group:01ARZ3NDEKTSV4RRFFQ69G5F%02d:latest", index)
}

func (h *harness) advance(duration time.Duration) {
	end := h.now.Add(duration)
	for h.now.Before(end) {
		h.now = h.now.Add(h.engine.config.Tick)
		if h.now.After(end) {
			h.now = end
		}
		h.engine.Tick(h.now)
	}
}

func (h *harness) watch(sink *fakeSink, channels ...string) {
	h.t.Helper()
	if err := h.engine.Watch(sink, 0, channels, h.now); err != nil {
		h.t.Fatal(err)
	}
}

func (h *harness) ready(channel string) {
	tail := Cursor{}
	if h.epochs[channel] == "" {
		h.epochs[channel] = "epoch-1"
	}
	if h.streams[channel] > 0 {
		tail = Cursor{Epoch: h.epochs[channel], StreamID: fmt.Sprintf("%d-0", h.streams[channel])}
	}
	h.engine.FeedReady(channel, h.runtime.feeds[channel], tail, h.now)
}

func (h *harness) authorizeAll(denied ...string) {
	h.t.Helper()
	refused := make(map[string]bool)
	for _, channel := range denied {
		refused[channel] = true
	}
	for requests := h.runtime.takeRequests(); len(requests) > 0; requests = h.runtime.takeRequests() {
		for _, request := range requests {
			allowed := make(map[string]bool)
			for _, channel := range request.Channels {
				allowed[channel] = !refused[channel]
			}
			h.engine.CompleteAuthorization(request.ID, allowed, nil, h.now)
		}
	}
}

func (h *harness) active(sink *fakeSink, channels ...string) {
	h.t.Helper()
	h.watch(sink, channels...)
	for _, channel := range channels {
		h.ready(channel)
	}
	h.authorizeAll()
}

func (h *harness) cursor(channel string) (string, string, string) {
	if h.epochs[channel] == "" {
		h.epochs[channel] = "epoch-1"
	}
	previous := ""
	if h.streams[channel] > 0 {
		previous = fmt.Sprintf("%d-0", h.streams[channel])
	}
	h.streams[channel]++
	return h.epochs[channel], fmt.Sprintf("%d-0", h.streams[channel]), previous
}

func (h *harness) publish(channel string, sequence int) {
	epoch, stream, previous := h.cursor(channel)
	data := fmt.Sprintf(`{"chatId":"01ARZ3NDEKTSV4RRFFQ69G5FAV","sequence":"%d"}`, sequence)
	h.engine.Publish(channel, h.runtime.feeds[channel], Update{Epoch: epoch, StreamID: stream, PreviousStreamID: previous, Data: []byte(data)}, h.now)
}

func (h *harness) markStale(channel string) {
	epoch, stream, previous := h.cursor(channel)
	h.engine.Publish(channel, h.runtime.feeds[channel], Update{Epoch: epoch, StreamID: stream, PreviousStreamID: previous, Stale: true}, h.now)
}

func staleItem(value item, skipped int) bool {
	return value.Stale && value.Data == nil && value.Skipped == skipped
}

func (h *harness) control(channel string, control Control, users ...string) {
	epoch, stream, previous := h.cursor(channel)
	h.engine.Publish(channel, h.runtime.feeds[channel], Update{Epoch: epoch, StreamID: stream, PreviousStreamID: previous, Control: control, UserIDs: users}, h.now)
}

func sequenceOf(t *testing.T, value item) int {
	t.Helper()
	var data struct {
		Sequence string `json:"sequence"`
	}
	if err := json.Unmarshal(value.Data, &data); err != nil {
		t.Fatal(err)
	}
	var sequence int
	fmt.Sscan(data.Sequence, &sequence)
	return sequence
}

func TestQuietChannelDeliversImmediately(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	h.active(sink, channelName(1))
	h.publish(channelName(1), 7)
	frames := sink.take(t)
	if len(frames) != 1 || frames[0].Type != "latest" || len(frames[0].Items) != 1 || frames[0].Items[0].Channel != channelName(1) || frames[0].Items[0].Skipped != 0 || sequenceOf(t, frames[0].Items[0]) != 7 {
		t.Fatalf("quiet publication frames = %+v", frames)
	}
}

func TestBurstYieldsLeadingAndOneTrailingItem(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	h.active(sink, channelName(1))
	for sequence := 1; sequence <= 80; sequence++ {
		h.publish(channelName(1), sequence)
		h.advance(12 * time.Millisecond)
	}
	h.advance(2 * time.Second)
	frames := sink.take(t)
	if len(frames) != 2 {
		t.Fatalf("burst frames = %+v, want leading and trailing", frames)
	}
	if first := frames[0].Items; len(first) != 1 || first[0].Skipped != 0 || sequenceOf(t, first[0]) != 1 {
		t.Fatalf("leading item = %+v", first)
	}
	if last := frames[1].Items; len(last) != 1 || last[0].Skipped != 78 || sequenceOf(t, last[0]) != 80 {
		t.Fatalf("trailing item = %+v, want sequence 80 with 78 skipped", last)
	}
}

func TestTrailingFlushRespectsWindowAndChannelPhase(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	h.active(sink, channelName(1))
	started := h.now
	h.publish(channelName(1), 1)
	h.advance(10 * time.Millisecond)
	h.publish(channelName(1), 2)
	var trailingAt time.Time
	for range 60 {
		h.advance(h.engine.config.Tick)
		if len(sink.frames) == 2 {
			trailingAt = h.now
			break
		}
	}
	elapsed := trailingAt.Sub(started)
	if trailingAt.IsZero() || elapsed < time.Second || elapsed >= 2*time.Second {
		t.Fatalf("trailing flush after %s, want within one window after the first window", elapsed)
	}
	period := int64(time.Second / h.engine.config.Tick)
	ch := h.engine.channels[channelName(1)]
	if h.engine.tickIndex(trailingAt)%period != int64(ch.phase%uint32(period)) {
		t.Fatalf("trailing flush tick %d is not on the channel phase %d", h.engine.tickIndex(trailingAt)%period, ch.phase%uint32(period))
	}
}

func TestWindowLimits(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	for _, window := range []time.Duration{249 * time.Millisecond, 1001 * time.Millisecond, 5 * time.Second} {
		if err := h.engine.Watch(sink, window, []string{channelName(1)}, h.now); !errors.Is(err, ErrInvalidWindow) {
			t.Fatalf("window %s error = %v", window, err)
		}
	}
	for requested, want := range map[time.Duration]time.Duration{0: time.Second, 250 * time.Millisecond: 250 * time.Millisecond, 333 * time.Millisecond: 350 * time.Millisecond, time.Second: time.Second} {
		if got, err := h.engine.Window(requested); err != nil || got != want {
			t.Fatalf("Window(%s) = %s/%v, want %s", requested, got, err, want)
		}
	}
	config := testConfig()
	config.MinWindow = 500 * time.Millisecond
	floor := newHarness(t, config)
	if err := floor.engine.Watch(sink, 400*time.Millisecond, []string{channelName(1)}, floor.now); !errors.Is(err, ErrInvalidWindow) {
		t.Fatalf("configured floor error = %v", err)
	}
}

func TestOneBatchedFramePerSocketPerTick(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	channels := []string{channelName(1), channelName(2), channelName(3)}
	h.active(sink, channels...)
	for _, channel := range channels {
		h.publish(channel, 1)
	}
	if frames := sink.take(t); len(frames) != 1 || len(frames[0].Items) != 1 {
		t.Fatalf("same-tick leading frames = %+v, want one frame", frames)
	}
	h.advance(h.engine.config.Tick)
	if frames := sink.take(t); len(frames) != 1 || len(frames[0].Items) != 2 {
		t.Fatalf("deferred frames = %+v, want one batched frame with two items", frames)
	}
}

func TestOverflowCarriesToTheNextFlush(t *testing.T) {
	config := testConfig()
	config.MaxFrameBytes = 2048
	h := newHarness(t, config)
	sink := &fakeSink{user: "u"}
	channels := []string{channelName(1), channelName(2), channelName(3)}
	h.active(sink, channels...)
	large := fmt.Sprintf(`{"preview":"%s"}`, strings.Repeat("x", 1000))
	for _, channel := range channels {
		epoch, stream, previous := h.cursor(channel)
		h.engine.Publish(channel, h.runtime.feeds[channel], Update{Epoch: epoch, StreamID: stream, PreviousStreamID: previous, Data: []byte(large)}, h.now)
	}
	var perTick []int
	for range 4 {
		for _, frame := range sink.frames {
			if frame.Size() > config.MaxFrameBytes {
				t.Fatalf("frame of %d bytes exceeds %d", frame.Size(), config.MaxFrameBytes)
			}
		}
		items := 0
		for _, frame := range sink.take(t) {
			items += len(frame.Items)
		}
		perTick = append(perTick, items)
		h.advance(h.engine.config.Tick)
	}
	if fmt.Sprint(perTick) != "[1 1 1 0]" {
		t.Fatalf("items per tick = %v, want overflow carried one tick at a time", perTick)
	}
	if h.observer[OutcomeDeferred] == 0 {
		t.Fatal("overflow was not counted")
	}
}

func TestRevokeDeliversOnlyEarlierValues(t *testing.T) {
	h := newHarness(t, testConfig())
	removed, member := &fakeSink{user: "u"}, &fakeSink{user: "v"}
	h.active(removed, channelName(1))
	h.active(member, channelName(1))
	h.publish(channelName(1), 1)
	h.control(channelName(1), ControlRevoke, "u")
	h.publish(channelName(1), 2)
	h.authorizeAll(channelName(1))
	h.advance(3 * time.Second)
	frames := removed.take(t)
	if len(frames) != 2 || len(frames[0].Items) != 1 || sequenceOf(t, frames[0].Items[0]) != 1 || frames[1].Type != "unsubscribed" || frames[1].Reason != "revoked" || frames[1].Channel != channelName(1) {
		t.Fatalf("revoked member frames = %+v, want m1 then unsubscribed", frames)
	}
	kept := member.take(t)
	if len(kept) != 2 || sequenceOf(t, kept[1].Items[0]) != 2 {
		t.Fatalf("remaining member frames = %+v", kept)
	}
}

func TestPendingValueWithheldAfterRevoke(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	h.active(sink, channelName(1))
	h.publish(channelName(1), 1)
	h.advance(100 * time.Millisecond)
	h.publish(channelName(1), 2)
	h.control(channelName(1), ControlRevoke, "u")
	h.authorizeAll(channelName(1))
	h.advance(3 * time.Second)
	frames := sink.take(t)
	if len(frames) != 2 || sequenceOf(t, frames[0].Items[0]) != 1 || frames[1].Type != "unsubscribed" {
		t.Fatalf("frames = %+v, want only m1 before removal", frames)
	}
}

func TestRevokeWhilePendingCancelsTheSubscription(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	h.watch(sink, channelName(1))
	h.ready(channelName(1))
	requests := h.runtime.takeRequests()
	if len(requests) != 1 {
		t.Fatalf("authorization requests = %+v", requests)
	}
	h.control(channelName(1), ControlRevoke, "u")
	h.engine.CompleteAuthorization(requests[0].ID, map[string]bool{channelName(1): true}, nil, h.now)
	h.authorizeAll(channelName(1))
	h.publish(channelName(1), 1)
	h.advance(2 * time.Second)
	frames := sink.take(t)
	if len(frames) != 1 || frames[0].Type != "unsubscribed" || frames[0].Reason != "revoked" {
		t.Fatalf("frames = %+v, want only the revocation", frames)
	}
	if counts := h.engine.Counts(); counts != (Counts{}) {
		t.Fatalf("counts after pending revocation = %+v", counts)
	}
}

func TestAuthorizationWaitsForFeedReadiness(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	h.watch(sink, channelName(1))
	if requests := h.runtime.takeRequests(); len(requests) != 0 {
		t.Fatalf("authorized before the feed was ready: %+v", requests)
	}
	h.ready(channelName(1))
	if requests := h.runtime.takeRequests(); len(requests) != 1 || requests[0].Subscriber != Subscriber(sink) || len(requests[0].Channels) != 1 {
		t.Fatalf("requests after readiness = %+v", requests)
	}
}

func TestFeedReconnectPausesThenReauthorizes(t *testing.T) {
	h := newHarness(t, testConfig())
	kept, removed := &fakeSink{user: "u"}, &fakeSink{user: "w"}
	h.active(kept, channelName(1))
	h.active(removed, channelName(1))
	h.publish(channelName(1), 1)
	kept.take(t)
	removed.take(t)
	h.engine.FeedLost(channelName(1), h.runtime.feeds[channelName(1)])
	h.streams[channelName(1)] = 10
	h.ready(channelName(1))
	h.publish(channelName(1), 2)
	h.advance(2 * time.Second)
	if frames := kept.take(t); len(frames) != 0 {
		t.Fatalf("paused subscription received %+v", frames)
	}
	requests := h.runtime.takeRequests()
	if len(requests) != 2 {
		t.Fatalf("reauthorization requests = %+v", requests)
	}
	for _, request := range requests {
		allowed := map[string]bool{channelName(1): request.Subscriber == Subscriber(kept)}
		h.engine.CompleteAuthorization(request.ID, allowed, nil, h.now)
	}
	resumed := kept.take(t)
	if len(resumed) != 1 || len(resumed[0].Items) != 1 || !staleItem(resumed[0].Items[0], 1) {
		t.Fatalf("resumed frames = %+v, want a stale item counting m2", resumed)
	}
	if frames := removed.take(t); len(frames) != 1 || frames[0].Type != "unsubscribed" || frames[0].Reason != "revoked" {
		t.Fatalf("denied frames = %+v", frames)
	}
}

func TestCursorGapPausesActiveSubscriptions(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	h.active(sink, channelName(1))
	h.publish(channelName(1), 1)
	sink.take(t)
	h.streams[channelName(1)] += 3
	h.advance(2 * time.Second)
	h.publish(channelName(1), 5)
	h.advance(2 * time.Second)
	if frames := sink.take(t); len(frames) != 0 {
		t.Fatalf("delivered across a cursor gap: %+v", frames)
	}
	h.authorizeAll()
	if frames := sink.take(t); len(frames) != 1 || !staleItem(frames[0].Items[0], 1) {
		t.Fatalf("frames after reauthorization = %+v", frames)
	}
	h.epochs[channelName(1)] = "epoch-2"
	h.streams[channelName(1)] = 0
	h.advance(2 * time.Second)
	h.publish(channelName(1), 6)
	if frames := sink.take(t); len(frames) != 0 || len(h.runtime.requests) != 1 {
		t.Fatalf("epoch change frames = %+v requests = %+v", frames, h.runtime.requests)
	}
}

func TestCloseRemovesEveryWatcherAndStopsTheFeed(t *testing.T) {
	h := newHarness(t, testConfig())
	first, second := &fakeSink{user: "u"}, &fakeSink{user: "v"}
	h.active(first, channelName(1))
	h.active(second, channelName(1))
	h.control(channelName(1), ControlClose)
	for _, sink := range []*fakeSink{first, second} {
		if frames := sink.take(t); len(frames) != 1 || frames[0].Reason != "closed" {
			t.Fatalf("close frames = %+v", frames)
		}
	}
	if _, running := h.runtime.feeds[channelName(1)]; running || len(h.engine.channels) != 0 {
		t.Fatal("closed channel kept its feed")
	}
}

func TestOversizeDataIsDroppedAndCounted(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	h.active(sink, channelName(1))
	epoch, stream, previous := h.cursor(channelName(1))
	h.engine.Publish(channelName(1), h.runtime.feeds[channelName(1)], Update{Epoch: epoch, StreamID: stream, PreviousStreamID: previous, Data: []byte(`{"preview":"` + strings.Repeat("x", 1100) + `"}`)}, h.now)
	h.publish(channelName(1), 2)
	frames := sink.take(t)
	if len(frames) != 1 || sequenceOf(t, frames[0].Items[0]) != 2 || frames[0].Items[0].Skipped != 0 || h.observer[OutcomeOversize] != 1 {
		t.Fatalf("frames = %+v oversize = %d", frames, h.observer[OutcomeOversize])
	}
}

func TestSubscriptionLimits(t *testing.T) {
	config := testConfig()
	config.PerSubscriber = 2
	config.PerNode = 3
	h := newHarness(t, config)
	first, second := &fakeSink{user: "u"}, &fakeSink{user: "v"}
	if err := h.engine.Watch(first, 0, []string{channelName(1), channelName(2), channelName(3)}, h.now); !errors.Is(err, ErrLimit) {
		t.Fatalf("per-socket limit error = %v", err)
	}
	h.watch(first, channelName(1), channelName(2))
	if err := h.engine.Watch(second, 0, []string{channelName(1), channelName(2)}, h.now); !errors.Is(err, ErrLimit) {
		t.Fatalf("per-node limit error = %v", err)
	}
	h.watch(first, channelName(3))
	h.watch(second, channelName(1), channelName(2))
	if _, running := h.runtime.feeds[channelName(3)]; !running {
		t.Fatal("replacement did not keep the new channel")
	}
	h.engine.RemoveSubscriber(first)
	h.engine.RemoveSubscriber(second)
	if len(h.runtime.feeds) != 0 || h.engine.total != 0 {
		t.Fatalf("feeds %v total %d after removal", h.runtime.feeds, h.engine.total)
	}
}

func TestReplacementAuthorizesOnlyAddedChannels(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	h.active(sink, channelName(1))
	h.watch(sink, channelName(1), channelName(2))
	h.ready(channelName(2))
	requests := h.runtime.takeRequests()
	if len(requests) != 1 || len(requests[0].Channels) != 1 || requests[0].Channels[0] != channelName(2) {
		t.Fatalf("replacement requests = %+v", requests)
	}
}

func TestDependencyFailureRetriesWithBackoff(t *testing.T) {
	h := newHarness(t, testConfig())
	h.engine.random = func() float64 { return 0.5 }
	sink := &fakeSink{user: "u"}
	h.watch(sink, channelName(1))
	h.ready(channelName(1))
	request := h.runtime.takeRequests()[0]
	h.engine.CompleteAuthorization(request.ID, nil, errors.New("unavailable"), h.now)
	h.advance(500 * time.Millisecond)
	if len(h.runtime.requests) != 0 {
		t.Fatal("retried before the backoff elapsed")
	}
	h.advance(2 * time.Second)
	if requests := h.runtime.takeRequests(); len(requests) != 1 {
		t.Fatalf("retry requests = %+v", requests)
	}
}

func TestDependencyFailureRetryIsJittered(t *testing.T) {
	for _, c := range []struct {
		sample float64
		retry  time.Duration
	}{{0, 800 * time.Millisecond}, {1, 1200 * time.Millisecond}} {
		config := testConfig()
		config.SweepInterval = config.Tick
		h := newHarness(t, config)
		h.engine.random = func() float64 { return c.sample }
		sink := &fakeSink{user: "u"}
		h.watch(sink, channelName(1))
		h.ready(channelName(1))
		request := h.runtime.takeRequests()[0]
		h.engine.CompleteAuthorization(request.ID, nil, errors.New("unavailable"), h.now)
		h.advance(c.retry - h.engine.config.Tick)
		if len(h.runtime.requests) != 0 {
			t.Fatalf("sample %v retried before %s", c.sample, c.retry)
		}
		h.advance(h.engine.config.Tick)
		if requests := h.runtime.takeRequests(); len(requests) != 1 {
			t.Fatalf("sample %v retry requests at %s = %+v", c.sample, c.retry, requests)
		}
	}
}

func TestLeaseExpiryReauthorizes(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	h.active(sink, channelName(1))
	h.advance(10*time.Minute + 2*time.Second)
	requests := h.runtime.takeRequests()
	if len(requests) != 1 {
		t.Fatalf("lease requests = %+v", requests)
	}
	h.engine.CompleteAuthorization(requests[0].ID, nil, ErrDenied, h.now)
	if frames := sink.take(t); len(frames) != 1 || frames[0].Reason != "revoked" {
		t.Fatalf("lease denial frames = %+v", frames)
	}
}

func TestInvalidConfigurationIsRejected(t *testing.T) {
	config := testConfig()
	config.MaxWindow = 1010 * time.Millisecond
	if _, err := New(config, &fakeRuntime{}, countingObserver{}); err == nil {
		t.Fatal("accepted a window limit that is not a tick multiple")
	}
}

func TestFirstEnvelopeAfterALiveOnlyPublicationPauses(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	h.streams[channelName(1)] = 3
	h.active(sink, channelName(1))
	h.streams[channelName(1)]++
	h.publish(channelName(1), 9)
	h.advance(2 * time.Second)
	if frames := sink.take(t); len(frames) != 0 {
		t.Fatalf("delivered a value that follows an unseen publication: %+v", frames)
	}
	if requests := h.runtime.takeRequests(); len(requests) != 1 {
		t.Fatalf("reauthorization requests = %+v", requests)
	}
}

func TestEnvelopesAlreadyCoveredByTheTailKeepTheCursor(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	h.streams[channelName(1)] = 3
	h.active(sink, channelName(1))
	epoch := h.epochs[channelName(1)]
	h.engine.Publish(channelName(1), h.runtime.feeds[channelName(1)], Update{Epoch: epoch, StreamID: "3-0", PreviousStreamID: "2-0", Data: []byte(`{"sequence":"3"}`)}, h.now)
	h.advance(2 * time.Second)
	h.publish(channelName(1), 4)
	frames := sink.take(t)
	if len(frames) != 2 || sequenceOf(t, frames[1].Items[0]) != 4 || len(h.runtime.requests) != 0 {
		t.Fatalf("frames = %+v requests = %+v", frames, h.runtime.requests)
	}
}

func TestOverdueTickCannotSendASecondFrameInTheCurrentTick(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	h.active(sink, channelName(1), channelName(2), channelName(3))
	h.publish(channelName(1), 1)
	h.publish(channelName(2), 1)
	current := h.engine.tickIndex(h.now)
	h.engine.mu.Lock()
	h.engine.setDueLocked(h.engine.subscribers[sink].subscriptions[channelName(2)], current-1)
	h.engine.mu.Unlock()
	h.engine.Tick(h.now.Add(-h.engine.config.Tick))
	h.publish(channelName(3), 1)
	if frames := sink.take(t); len(frames) != 1 {
		t.Fatalf("frames in one tick = %d, want 1", len(frames))
	}
	h.advance(h.engine.config.Tick)
	if frames := sink.take(t); len(frames) != 1 || len(frames[0].Items) != 2 {
		t.Fatalf("next tick frames = %+v, want both deferred items together", frames)
	}
}

func TestAQuietChannelDeliversAtOnceEvenAfterALateTrailingFlush(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	h.active(sink, channelName(1))
	h.publish(channelName(1), 1)
	h.advance(10 * time.Millisecond)
	h.publish(channelName(1), 2)
	if pending := len(h.engine.channels[channelName(1)].unscheduled); pending != 0 {
		t.Fatalf("a scheduled watcher stayed in the publication fan-out set: %d", pending)
	}
	for range 40 {
		if len(sink.frames) == 2 {
			break
		}
		h.advance(h.engine.config.Tick)
	}
	if len(sink.frames) != 2 {
		t.Fatalf("trailing flush never arrived: %d frames", len(sink.frames))
	}
	sink.take(t)
	h.advance(100 * time.Millisecond)
	h.publish(channelName(1), 3)
	if frames := sink.take(t); len(frames) != 1 || sequenceOf(t, frames[0].Items[0]) != 3 {
		t.Fatalf("publication after a quiet window = %+v, want immediate delivery", frames)
	}
}

func TestReschedulingKeepsOneBucketEntryPerSubscription(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	h.active(sink, channelName(1))
	h.publish(channelName(1), 1)
	h.publish(channelName(1), 2)
	for i := range 50 {
		window := []time.Duration{250 * time.Millisecond, time.Second}[i%2]
		if err := h.engine.Watch(sink, window, []string{channelName(1)}, h.now); err != nil {
			t.Fatal(err)
		}
	}
	entries := 0
	for _, bucket := range h.engine.buckets {
		entries += len(bucket)
	}
	if entries != 1 {
		t.Fatalf("bucket entries = %d, want 1", entries)
	}
	h.engine.RemoveSubscriber(sink)
	if len(h.engine.buckets) != 0 {
		t.Fatalf("removal left %d buckets", len(h.engine.buckets))
	}
}

func TestEmptyReplacementKeepsTheInFlightAuthorization(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	h.watch(sink, channelName(1))
	h.ready(channelName(1))
	first := h.runtime.takeRequests()
	if err := h.engine.Watch(sink, 0, nil, h.now); err != nil {
		t.Fatal(err)
	}
	h.watch(sink, channelName(1))
	h.ready(channelName(1))
	if requests := h.runtime.takeRequests(); len(first) != 1 || len(requests) != 0 {
		t.Fatalf("requests = %d then %d, want one in flight per socket", len(first), len(requests))
	}
	h.engine.CompleteAuthorization(first[0].ID, map[string]bool{channelName(1): true}, nil, h.now)
	if requests := h.runtime.takeRequests(); len(requests) != 1 {
		t.Fatalf("follow-up requests = %+v", requests)
	}
}

func TestAQuietChannelPullsAPendingFlushForward(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	h.active(sink, channelName(1))
	h.publish(channelName(1), 1)
	h.advance(10 * time.Millisecond)
	h.publish(channelName(1), 2)
	sink.take(t)
	h.advance(1090 * time.Millisecond)
	if frames := sink.take(t); len(frames) != 0 {
		t.Fatalf("trailing flush landed before the quiet window ended: %+v", frames)
	}
	h.publish(channelName(1), 3)
	frames := sink.take(t)
	if len(frames) != 1 || sequenceOf(t, frames[0].Items[0]) != 3 || frames[0].Items[0].Skipped != 1 {
		t.Fatalf("publication after a quiet window = %+v, want immediate delivery skipping the pending value", frames)
	}
	h.advance(2 * time.Second)
	if frames := sink.take(t); len(frames) != 0 {
		t.Fatalf("the pulled-forward flush still fired: %+v", frames)
	}
}

func TestEmptyReplacementKeepsTheSocketFrameLimit(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	h.active(sink, channelName(1))
	h.active(&fakeSink{user: "v"}, channelName(2))
	h.publish(channelName(1), 1)
	if err := h.engine.Watch(sink, 0, nil, h.now); err != nil {
		t.Fatal(err)
	}
	h.watch(sink, channelName(2))
	h.authorizeAll()
	h.publish(channelName(2), 1)
	if frames := sink.take(t); len(frames) != 1 {
		t.Fatalf("frames in one tick across an empty replacement = %d, want 1", len(frames))
	}
	h.advance(h.engine.config.Tick)
	if frames := sink.take(t); len(frames) != 1 || frames[0].Items[0].Channel != channelName(2) {
		t.Fatalf("deferred frame = %+v", frames)
	}
}

func TestStaleMarkerReachesQuietSubscribersWithoutAValue(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	h.active(sink, channelName(1))
	h.publish(channelName(1), 1)
	sink.take(t)
	h.advance(2 * time.Second)
	h.markStale(channelName(1))
	frames := sink.take(t)
	if len(frames) != 1 || len(frames[0].Items) != 1 || !staleItem(frames[0].Items[0], 0) {
		t.Fatalf("stale frames = %+v", frames)
	}
	if h.observer[OutcomeStale] != 1 || h.observer[OutcomeSkipped] != 0 {
		t.Fatalf("observed %+v", h.observer)
	}
	h.advance(2 * time.Second)
	if frames := sink.take(t); len(frames) != 0 {
		t.Fatalf("a delivered stale marker was repeated: %+v", frames)
	}
}

func TestStaleMarkersCoalesceWithValuesWithoutCountingAsSkipped(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	h.active(sink, channelName(1))
	h.publish(channelName(1), 1)
	for range 3 {
		h.advance(50 * time.Millisecond)
		h.markStale(channelName(1))
	}
	h.publish(channelName(1), 5)
	h.markStale(channelName(1))
	h.advance(2 * time.Second)
	frames := sink.take(t)
	if len(frames) != 2 || sequenceOf(t, frames[0].Items[0]) != 1 || len(frames[1].Items) != 1 || !staleItem(frames[1].Items[0], 1) {
		t.Fatalf("frames = %+v, want the leading value and one stale item counting m5", frames)
	}
	h.advance(2 * time.Second)
	h.publish(channelName(1), 6)
	frames = sink.take(t)
	if len(frames) != 1 || frames[0].Items[0].Stale || frames[0].Items[0].Skipped != 0 || sequenceOf(t, frames[0].Items[0]) != 6 {
		t.Fatalf("value after the stale item = %+v", frames)
	}
}

func TestValueAfterAStaleMarkerStillReportsStaleness(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	h.active(sink, channelName(1))
	h.publish(channelName(1), 1)
	h.advance(50 * time.Millisecond)
	h.markStale(channelName(1))
	h.publish(channelName(1), 3)
	h.advance(2 * time.Second)
	frames := sink.take(t)
	if len(frames) != 2 || !staleItem(frames[1].Items[0], 1) {
		t.Fatalf("frames = %+v, want the stale marker to survive the later value", frames)
	}
}

func TestRevocationAfterAPendingStaleMarkerWithholdsIt(t *testing.T) {
	h := newHarness(t, testConfig())
	revoked, kept := &fakeSink{user: "01BX5ZZKBKACTAV9WEVGEMMVS0"}, &fakeSink{user: "u"}
	h.active(revoked, channelName(1))
	h.active(kept, channelName(1))
	h.publish(channelName(1), 1)
	revoked.take(t)
	kept.take(t)
	h.advance(50 * time.Millisecond)
	h.markStale(channelName(1))
	h.control(channelName(1), ControlRevoke, revoked.user)
	h.authorizeAll(channelName(1))
	h.advance(2 * time.Second)
	if frames := revoked.take(t); len(frames) != 1 || frames[0].Type != "unsubscribed" || frames[0].Reason != "revoked" {
		t.Fatalf("revoked frames = %+v, want only the removal", frames)
	}
	if frames := kept.take(t); len(frames) != 1 || !staleItem(frames[0].Items[0], 0) {
		t.Fatalf("kept frames = %+v", frames)
	}
	h.markStale(channelName(1))
	h.advance(50 * time.Millisecond)
	h.markStale(channelName(1))
	h.control(channelName(1), ControlClose)
	h.advance(2 * time.Second)
	frames := kept.take(t)
	if len(frames) != 2 || !staleItem(frames[0].Items[0], 0) || frames[1].Type != "unsubscribed" || frames[1].Reason != "closed" {
		t.Fatalf("frames around closure = %+v, want the earlier stale item and then only the closure", frames)
	}
}

func TestFeedLossWithoutALaterValueSendsAStaleItemAfterReauthorization(t *testing.T) {
	h := newHarness(t, testConfig())
	kept, denied := &fakeSink{user: "u"}, &fakeSink{user: "w"}
	h.active(kept, channelName(1))
	h.active(denied, channelName(1))
	h.publish(channelName(1), 1)
	kept.take(t)
	denied.take(t)
	h.engine.FeedLost(channelName(1), h.runtime.feeds[channelName(1)])
	h.ready(channelName(1))
	h.advance(2 * time.Second)
	if frames := kept.take(t); len(frames) != 0 {
		t.Fatalf("paused subscription received %+v before reauthorization", frames)
	}
	for _, request := range h.runtime.takeRequests() {
		allowed := map[string]bool{channelName(1): request.Subscriber == Subscriber(kept)}
		h.engine.CompleteAuthorization(request.ID, allowed, nil, h.now)
	}
	if frames := kept.take(t); len(frames) != 1 || len(frames[0].Items) != 1 || !staleItem(frames[0].Items[0], 0) {
		t.Fatalf("reauthorized frames = %+v, want one stale item", frames)
	}
	if frames := denied.take(t); len(frames) != 1 || frames[0].Type != "unsubscribed" {
		t.Fatalf("denied frames = %+v, want only the removal", frames)
	}
	h.advance(2 * time.Second)
	if frames := kept.take(t); len(frames) != 0 {
		t.Fatalf("stale item repeated: %+v", frames)
	}
}

func TestStaleMarkerWhilePausedWaitsForReauthorization(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	h.active(sink, channelName(1))
	h.advance(10*time.Minute + 2*time.Second)
	h.markStale(channelName(1))
	if frames := sink.take(t); len(frames) != 0 {
		t.Fatalf("paused subscription received %+v", frames)
	}
	requests := h.runtime.takeRequests()
	if len(requests) != 1 {
		t.Fatalf("lease requests = %+v", requests)
	}
	h.engine.CompleteAuthorization(requests[0].ID, map[string]bool{channelName(1): true}, nil, h.now)
	if frames := sink.take(t); len(frames) != 1 || !staleItem(frames[0].Items[0], 0) {
		t.Fatalf("frames after renewal = %+v", frames)
	}
}

func TestStaleMarkerBeforeASubscriptionIsNotReplayedToIt(t *testing.T) {
	h := newHarness(t, testConfig())
	first, later := &fakeSink{user: "u"}, &fakeSink{user: "v"}
	h.active(first, channelName(1))
	h.markStale(channelName(1))
	first.take(t)
	h.active(later, channelName(1))
	h.advance(2 * time.Second)
	if frames := later.take(t); len(frames) != 0 {
		t.Fatalf("new subscription received an earlier stale marker: %+v", frames)
	}
}

func TestDelayedRevokeOfAStillAuthorizedMemberResumesWithAStaleItem(t *testing.T) {
	h := newHarness(t, testConfig())
	rejoined := &fakeSink{user: "u"}
	h.active(rejoined, channelName(1))
	h.publish(channelName(1), 1)
	rejoined.take(t)
	h.control(channelName(1), ControlRevoke, "u")
	h.publish(channelName(1), 2)
	h.advance(2 * time.Second)
	if frames := rejoined.take(t); len(frames) != 0 {
		t.Fatalf("frames before reauthorization = %+v, want delivery fenced", frames)
	}
	requests := h.runtime.takeRequests()
	if len(requests) != 1 || len(requests[0].Channels) != 1 {
		t.Fatalf("authorization requests = %+v, want one targeted recheck", requests)
	}
	h.engine.CompleteAuthorization(requests[0].ID, map[string]bool{channelName(1): true}, nil, h.now)
	frames := rejoined.take(t)
	if len(frames) != 1 || frames[0].Type != "latest" || len(frames[0].Items) != 1 || !frames[0].Items[0].Stale {
		t.Fatalf("frames after reauthorization = %+v, want one stale item that sends the client to recovery", frames)
	}
}

func TestRevokeAlreadyCoveredByTheSampledTailIsIgnored(t *testing.T) {
	h := newHarness(t, testConfig())
	sink := &fakeSink{user: "u"}
	h.streams[channelName(1)] = 3
	h.active(sink, channelName(1))
	epoch := h.epochs[channelName(1)]
	h.engine.Publish(channelName(1), h.runtime.feeds[channelName(1)], Update{Epoch: epoch, StreamID: "2-0", PreviousStreamID: "1-0", Control: ControlRevoke, UserIDs: []string{"u"}}, h.now)
	if requests := h.runtime.takeRequests(); len(requests) != 0 {
		t.Fatalf("authorization requests = %+v, want none for a control the authorization already follows", requests)
	}
	if counts := h.engine.Counts(); counts.Active != 1 {
		t.Fatalf("counts = %+v, want the subscription to stay active", counts)
	}
}
