package presence

import (
	"context"
	"encoding/json"
	"slices"
	"strconv"
	"time"

	"messenger/ws/internal/backoff"
	"messenger/ws/internal/monitoring"
	"messenger/ws/internal/redisroom"
	"messenger/ws/internal/roomname"
)

type bucket struct {
	id         int
	subjects   map[string]*subject
	seq        int64
	cancel     context.CancelFunc
	ready      chan struct{}
	generation uint64
	loading    bool
}

func (b *bucket) liveLocked() bool {
	select {
	case <-b.ready:
		return true
	default:
		return false
	}
}

type transition struct {
	UserID   string `json:"u"`
	Version  string `json:"v"`
	Seq      int64  `json:"s"`
	Online   bool   `json:"o"`
	LastSeen int64  `json:"l"`
}

func (h *Hub) bucketLocked(id int) *bucket {
	b := h.buckets[id]
	if b == nil {
		ctx, cancel := context.WithCancel(h.ctx)
		b = &bucket{id: id, subjects: make(map[string]*subject), cancel: cancel, ready: make(chan struct{}), generation: 1}
		h.buckets[id] = b
		h.wg.Add(1)
		go func() { defer h.wg.Done(); h.listen(ctx, b) }()
	}
	return b
}

func (h *Hub) forgetLocked(s *subject) {
	b := h.buckets[s.bucket]
	if b == nil {
		return
	}
	delete(b.subjects, s.id)
	if len(b.subjects) == 0 {
		b.cancel()
		delete(h.buckets, s.bucket)
	}
}

var feedRetry = backoff.Policy{Initial: 100 * time.Millisecond, Max: 5 * time.Second, Spread: 0.5}

func (h *Hub) listen(ctx context.Context, b *bucket) {
	failures := 0
	for subscribed := false; ctx.Err() == nil; {
		feed, err := h.store.SubscribePresence(ctx, b.id)
		if err != nil {
			retry := time.NewTimer(feedRetry.Delay(failures, h.random))
			select {
			case <-ctx.Done():
				retry.Stop()
				return
			case <-retry.C:
			}
			failures++
			continue
		}
		failures = 0
		h.markBucketLive(b)
		if subscribed {
			h.reloadBucketSnapshot(ctx, b)
		}
		subscribed = true
		for {
			live, err := feed.Receive(ctx)
			if err != nil {
				break
			}
			h.apply(ctx, b, live)
		}
		_ = feed.Close()
		h.loseBucket(b)
		h.metrics.PresenceResyncs.WithLabelValues("feed_lost").Inc()
	}
}

func (h *Hub) markBucketLive(b *bucket) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !b.liveLocked() {
		b.generation++
		close(b.ready)
	}
}

func (h *Hub) loseBucket(b *bucket) {
	h.mu.Lock()
	defer h.mu.Unlock()
	b.generation++
	b.seq = 0
	if b.liveLocked() {
		b.ready = make(chan struct{})
	}
	for _, s := range b.subjects {
		s.known = false
		s.state.Version = 0
	}
}

func (h *Hub) apply(ctx context.Context, b *bucket, live redisroom.Live) {
	var message struct {
		transition
		revocation
	}
	if err := json.Unmarshal([]byte(live.Raw), &message); err != nil {
		h.metrics.PresenceEvents.WithLabelValues("invalid").Inc()
		return
	}
	if message.Revoked != nil {
		var keys map[string]json.RawMessage
		_ = json.Unmarshal([]byte(live.Raw), &keys)
		foreign := slices.ContainsFunc(message.Revoked, func(id string) bool { return roomname.PresenceBucketOf(id) != b.id })
		_, exact := keys["r"]
		if len(keys) != 1 || !exact || len(message.Revoked) == 0 || foreign {
			h.metrics.PresenceEvents.WithLabelValues("invalid").Inc()
			return
		}
		h.revoke(message.Revoked)
		return
	}
	event := message.transition
	if roomname.PresenceBucketOf(event.UserID) != b.id {
		h.metrics.PresenceEvents.WithLabelValues("invalid").Inc()
		return
	}
	version, err := strconv.ParseInt(event.Version, 10, 64)
	if err != nil {
		h.metrics.PresenceEvents.WithLabelValues("invalid").Inc()
		return
	}
	h.mu.Lock()
	gap := b.seq != 0 && event.Seq != b.seq+1
	b.seq = event.Seq
	s := b.subjects[event.UserID]
	result := "unwatched"
	if s != nil {
		result = "stale"
		if version > s.state.Version {
			result = "matched"
			s.state = redisroom.PresenceState{Online: event.Online, Version: version, LastSeen: event.LastSeen}
			s.known = true
			h.markLocked(s, time.Now())
		}
	}
	h.mu.Unlock()
	h.metrics.PresenceEvents.WithLabelValues(result).Inc()
	if gap {
		h.metrics.PresenceResyncs.WithLabelValues("sequence_gap").Inc()
		h.reloadBucketSnapshot(ctx, b)
	}
}

func (h *Hub) reloadBucketSnapshot(ctx context.Context, b *bucket) {
	h.mu.Lock()
	b.generation++
	ids := make([]string, 0, len(b.subjects))
	for id, s := range b.subjects {
		s.known = false
		s.state.Version = 0
		ids = append(ids, id)
	}
	h.mu.Unlock()
	if err := h.acquireBackground(ctx); err != nil {
		return
	}
	defer h.releaseBackground()
	loadCtx, cancel := context.WithTimeout(ctx, h.config.Timeout)
	defer cancel()
	if err := h.loadSnapshots(loadCtx, ids); err != nil {
		h.logger.Warn("resync presence bucket", "bucket", b.id, "error", err)
	}
}

func (h *Hub) awaitBucketSubscriptions(ctx context.Context, ids []string) error {
	for {
		h.mu.Lock()
		var waiting chan struct{}
		for _, id := range ids {
			s := h.subjects[id]
			if s == nil {
				continue
			}
			if b := h.buckets[s.bucket]; b != nil && !b.liveLocked() {
				waiting = b.ready
				break
			}
		}
		h.mu.Unlock()
		if waiting == nil {
			return nil
		}
		select {
		case <-waiting:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func (h *Hub) loadSnapshotsAfterSubscribe(ctx context.Context, ids []string, background bool) error {
	if len(ids) == 0 {
		return nil
	}
	waitCtx, cancel := ctx, func() {}
	if background {
		waitCtx, cancel = context.WithTimeout(ctx, h.config.Timeout)
	}
	err := h.awaitBucketSubscriptions(waitCtx, ids)
	cancel()
	if err != nil {
		return monitoring.AtCommandStage(monitoring.PresenceFeed, err)
	}
	if background {
		if err := h.acquireBackground(ctx); err != nil {
			return err
		}
		defer h.releaseBackground()
		dependencyCtx, cancel := context.WithTimeout(ctx, h.config.Timeout)
		defer cancel()
		ctx = dependencyCtx
	}
	return h.loadSnapshots(ctx, ids)
}

type bucketMark struct {
	bucket     *bucket
	generation uint64
}

func (h *Hub) snapshotTargetsLocked(ids []string) ([]string, map[int]bucketMark) {
	targets := make([]string, 0, len(ids))
	marks := make(map[int]bucketMark)
	for _, id := range ids {
		s := h.subjects[id]
		if s == nil {
			continue
		}
		if b := h.buckets[s.bucket]; b != nil && b.liveLocked() {
			targets = append(targets, id)
			marks[s.bucket] = bucketMark{b, b.generation}
		}
	}
	return targets, marks
}

func (h *Hub) currentLocked(bucketID int, marks map[int]bucketMark) *bucket {
	mark, ok := marks[bucketID]
	if !ok || h.buckets[bucketID] != mark.bucket || mark.bucket.generation != mark.generation || !mark.bucket.liveLocked() {
		return nil
	}
	return mark.bucket
}

func (h *Hub) loadSnapshots(ctx context.Context, ids []string) error {
	for start := 0; start < len(ids); start += h.config.MaxWatched {
		chunk := ids[start:min(start+h.config.MaxWatched, len(ids))]
		h.mu.Lock()
		targets, marks := h.snapshotTargetsLocked(chunk)
		h.mu.Unlock()
		if len(targets) == 0 {
			continue
		}
		states, sequences, err := h.store.PresenceSnapshot(ctx, targets)
		if err != nil {
			return monitoring.AtCommandStage(monitoring.PresenceSnapshot, err)
		}
		now := time.Now()
		h.mu.Lock()
		for id, state := range states {
			s := h.subjects[id]
			if s == nil || h.currentLocked(s.bucket, marks) == nil || (s.known && state.Version <= s.state.Version) {
				continue
			}
			s.state, s.known = state, true
			h.markLocked(s, now)
		}
		for id, seq := range sequences {
			if b := h.currentLocked(id, marks); b != nil && b.seq == 0 {
				b.seq = seq
			}
		}
		h.mu.Unlock()
	}
	return nil
}
