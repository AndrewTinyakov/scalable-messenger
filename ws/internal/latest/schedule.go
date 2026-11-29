package latest

import (
	"bytes"
	"encoding/json"
	"slices"
	"strconv"
	"strings"
	"time"

	"messenger/ws/internal/protocol"
)

type Outcome string

const (
	OutcomeFrame        Outcome = "frame"
	OutcomeLeading      Outcome = "leading"
	OutcomeTrailing     Outcome = "trailing"
	OutcomeDeferred     Outcome = "deferred"
	OutcomeSkipped      Outcome = "skipped"
	OutcomeOversize     Outcome = "oversize"
	OutcomeRevoked      Outcome = "revoked"
	OutcomeClosed       Outcome = "closed"
	OutcomeGap          Outcome = "gap"
	OutcomeFeedLost     Outcome = "feed_lost"
	OutcomeLeaseExpired Outcome = "lease_expired"
	OutcomeAuthRetry    Outcome = "auth_retry"
	OutcomeStale        Outcome = "stale"
)

func outcomeForReason(reason Reason) Outcome {
	if reason == ReasonClosed {
		return OutcomeClosed
	}
	return OutcomeRevoked
}

const framePrefix = `{"type":"latest","version":1,"items":[`

func (e *Engine) tickIndex(now time.Time) int64 {
	return now.UnixNano() / int64(e.config.Tick)
}

func (e *Engine) advanceTickLocked(now time.Time) int64 {
	e.tick = max(e.tick, e.tickIndex(now))
	return e.tick
}

func (e *Engine) scheduleLocked(sub *subscription, now time.Time) {
	tick := int64(e.config.Tick)
	earliest := e.advanceTickLocked(now) + 1
	if !sub.sentAt.IsZero() {
		if next := (sub.sentAt.UnixNano() + int64(sub.window) + tick - 1) / tick; next > earliest {
			earliest = next
		}
	}
	period := int64(sub.window) / tick
	phase := int64(sub.channel.phase % uint32(period))
	e.scheduleAtLocked(sub, earliest+((phase-earliest%period)%period+period)%period)
}

func (e *Engine) scheduleAtLocked(sub *subscription, tick int64) {
	e.setDueLocked(sub, tick)
}

func (e *Engine) Tick(now time.Time) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.state == engineClosed {
		return
	}
	current := e.advanceTickLocked(now)
	due := make(map[*subscriber][]*subscription)
	for key, subs := range e.buckets {
		if key > current {
			continue
		}
		delete(e.buckets, key)
		for sub := range subs {
			sub.due = 0
			e.trackLocked(sub)
			if sub.state == subscriptionActive && sub.behind() {
				due[sub.subscriber] = append(due[sub.subscriber], sub)
			}
		}
	}
	for s, subs := range due {
		e.flushLocked(s, subs, now, OutcomeTrailing)
	}
	if !now.Before(e.nextSweep) {
		e.nextSweep = now.Add(e.config.SweepInterval)
		e.sweepLocked(now)
	}
}

func (e *Engine) flushLocked(s *subscriber, subs []*subscription, now time.Time, outcome Outcome) {
	current := e.advanceTickLocked(now)
	if s.frameTick >= current {
		for _, sub := range subs {
			e.scheduleAtLocked(sub, s.frameTick+1)
		}
		e.observer.ObserveLatest(OutcomeDeferred, len(subs))
		return
	}
	slices.SortFunc(subs, func(a, b *subscription) int { return strings.Compare(a.channel.name, b.channel.name) })
	var payload bytes.Buffer
	payload.WriteString(framePrefix)
	included, skipped, stale := 0, 0, 0
	for index, sub := range subs {
		item := e.itemLocked(sub)
		if included > 0 && payload.Len()+1+len(item)+2 > e.config.MaxFrameBytes {
			for _, rest := range subs[index:] {
				e.scheduleAtLocked(rest, current+1)
			}
			e.observer.ObserveLatest(OutcomeDeferred, len(subs)-index)
			break
		}
		if included > 0 {
			payload.WriteByte(',')
		}
		payload.Write(item)
		skipped += e.skippedLocked(sub)
		if sub.stale() {
			stale++
		}
		sub.sent = sub.channel.counter
		sub.staleSeen = sub.channel.stale
		sub.sentAt = now
		sub.gap = false
		included++
	}
	payload.WriteString("]}")
	s.frameTick = current
	s.sink.DeliverLatest(protocol.NewRawEventFrame(protocol.EventLatest, payload.Bytes()))
	e.observer.ObserveLatest(OutcomeFrame, 1)
	e.observer.ObserveLatest(outcome, included)
	e.observer.ObserveLatest(OutcomeSkipped, skipped)
	e.observer.ObserveLatest(OutcomeStale, stale)
}

func (e *Engine) skippedLocked(sub *subscription) int {
	skipped := int(sub.channel.counter - sub.sent)
	if sub.stale() {
		return skipped
	}
	return skipped - 1
}

func (e *Engine) itemLocked(sub *subscription) []byte {
	channel, _ := json.Marshal(sub.channel.name)
	item := make([]byte, 0, len(channel)+len(sub.channel.data)+48)
	item = append(item, `{"channel":`...)
	item = append(item, channel...)
	if sub.stale() {
		item = append(item, `,"stale":true`...)
	} else {
		item = append(item, `,"data":`...)
		item = append(item, sub.channel.data...)
	}
	item = append(item, `,"skipped":`...)
	item = strconv.AppendInt(item, int64(e.skippedLocked(sub)), 10)
	return append(item, '}')
}

func unsubscribedFrame(name string, reason Reason) (*protocol.EventFrame, error) {
	payload, err := json.Marshal(struct {
		Type    protocol.EventType `json:"type"`
		Version int                `json:"version"`
		Channel string             `json:"channel"`
		Reason  Reason             `json:"reason"`
	}{protocol.EventUnsubscribed, 1, name, reason})
	if err != nil {
		return nil, err
	}
	return protocol.NewRawEventFrame(protocol.EventUnsubscribed, payload), nil
}

func (e *Engine) sweepLocked(now time.Time) {
	for _, s := range e.subscribers {
		expired := 0
		for _, sub := range s.subscriptions {
			if sub.state == subscriptionActive && !now.Before(sub.authorizedAt.Add(e.config.Lease)) {
				e.setDueLocked(sub, 0)
				e.setStateLocked(sub, subscriptionPaused)
				e.queueLocked(sub)
				expired++
			}
		}
		if expired > 0 {
			e.observer.ObserveLatest(OutcomeLeaseExpired, expired)
		}
		e.dispatchLocked(s, now)
	}
}
