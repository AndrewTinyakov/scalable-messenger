package latest

import (
	"cmp"
	"strconv"
	"strings"
	"time"
)

type Control uint8

const (
	ControlNone Control = iota
	ControlRevoke
	ControlClose
)

type Cursor struct {
	Epoch    string
	StreamID string
}

type Update struct {
	Epoch            string
	StreamID         string
	PreviousStreamID string
	Data             []byte
	Control          Control
	UserIDs          []string
	Stale            bool
}

func (e *Engine) currentFeedLocked(name string, feed uint64) *channel {
	if e.state == engineClosed {
		return nil
	}
	if ch := e.channels[name]; ch != nil && ch.feed == feed {
		return ch
	}
	return nil
}

func (e *Engine) FeedReady(name string, feed uint64, tail Cursor, now time.Time) {
	e.mu.Lock()
	defer e.mu.Unlock()
	ch := e.currentFeedLocked(name, feed)
	if ch == nil || ch.feedState == feedReady {
		return
	}
	ch.feedState = feedReady
	ch.cursor, ch.epoch, ch.streamID = cursorKnown, tail.Epoch, tail.StreamID
	e.reauthorizeLocked(ch, now)
}

func (e *Engine) FeedLost(name string, feed uint64) {
	e.mu.Lock()
	defer e.mu.Unlock()
	ch := e.currentFeedLocked(name, feed)
	if ch == nil {
		return
	}
	ch.feedState = feedConnecting
	ch.cursor, ch.epoch, ch.streamID = cursorUnknown, "", ""
	e.pauseLocked(ch, OutcomeFeedLost)
}

func (e *Engine) pauseLocked(ch *channel, cause Outcome) {
	ch.generation++
	paused := 0
	for sub := range ch.subscriptions {
		if sub.state == subscriptionActive {
			e.setDueLocked(sub, 0)
			e.setStateLocked(sub, subscriptionPaused)
			paused++
		}
		sub.gap = true
	}
	e.observer.ObserveLatest(cause, paused)
}

func (e *Engine) reauthorizeLocked(ch *channel, now time.Time) {
	affected := make(map[*subscriber]struct{})
	for sub := range ch.subscriptions {
		if sub.state == subscriptionPending || sub.state == subscriptionPaused {
			e.queueLocked(sub)
			affected[sub.subscriber] = struct{}{}
		}
	}
	for s := range affected {
		e.dispatchLocked(s, now)
	}
}

func (e *Engine) Publish(name string, feed uint64, update Update, now time.Time) {
	e.mu.Lock()
	defer e.mu.Unlock()
	ch := e.currentFeedLocked(name, feed)
	if ch == nil || ch.feedState != feedReady {
		return
	}
	gap, advance := ch.follows(update)
	if gap {
		e.pauseLocked(ch, OutcomeGap)
		e.reauthorizeLocked(ch, now)
	}
	if advance {
		ch.cursor, ch.epoch, ch.streamID = cursorKnown, update.Epoch, update.StreamID
	}
	switch update.Control {
	case ControlRevoke:
		if advance {
			e.recheckRevokedLocked(ch, update.UserIDs, now)
		}
		return
	case ControlClose:
		for sub := range ch.subscriptions {
			e.removeLocked(sub, ReasonClosed)
		}
		return
	}
	switch {
	case update.Stale:
		ch.stale++
	case len(update.Data) == 0:
		return
	case len(update.Data) > e.config.MaxDataBytes:
		e.observer.ObserveLatest(OutcomeOversize, 1)
		return
	default:
		ch.counter++
		ch.data = update.Data
	}
	previous := ch.publishedAt
	ch.publishedAt = now
	candidates := ch.unscheduled
	if previous.IsZero() || now.Sub(previous) >= e.config.MinWindow {
		candidates = ch.subscriptions
	}
	ready := make(map[*subscriber][]*subscription)
	for sub := range candidates {
		if sub.state != subscriptionActive {
			continue
		}
		if sub.sentAt.IsZero() || previous.IsZero() || now.Sub(previous) >= sub.window {
			e.setDueLocked(sub, 0)
			ready[sub.subscriber] = append(ready[sub.subscriber], sub)
		} else if sub.due == 0 {
			e.scheduleLocked(sub, now)
		}
	}
	for s, subs := range ready {
		e.flushLocked(s, subs, now, OutcomeLeading)
	}
}

func (e *Engine) recheckRevokedLocked(ch *channel, userIDs []string, now time.Time) {
	revoked := make(map[string]bool, len(userIDs))
	for _, id := range userIDs {
		revoked[id] = true
	}
	affected := make(map[*subscriber]struct{})
	for sub := range ch.subscriptions {
		if !revoked[sub.subscriber.sink.UserID()] {
			continue
		}
		e.setDueLocked(sub, 0)
		if sub.state == subscriptionActive {
			e.setStateLocked(sub, subscriptionPaused)
		}
		sub.gap = true
		e.queueLocked(sub)
		affected[sub.subscriber] = struct{}{}
	}
	for s := range affected {
		e.dispatchLocked(s, now)
	}
}

func (ch *channel) follows(update Update) (gap, advance bool) {
	switch {
	case ch.cursor == cursorUnknown:
		return false, true
	case ch.streamID == "":
		return update.PreviousStreamID != "", true
	case update.Epoch == ch.epoch && compareStreamIDs(update.StreamID, ch.streamID) <= 0:
		return false, false
	default:
		return update.Epoch != ch.epoch || update.PreviousStreamID != ch.streamID, true
	}
}

func compareStreamIDs(left, right string) int {
	leftTime, leftSequence := splitStreamID(left)
	rightTime, rightSequence := splitStreamID(right)
	if order := cmp.Compare(leftTime, rightTime); order != 0 {
		return order
	}
	return cmp.Compare(leftSequence, rightSequence)
}

func splitStreamID(id string) (uint64, uint64) {
	milliseconds, sequence, _ := strings.Cut(id, "-")
	first, _ := strconv.ParseUint(milliseconds, 10, 64)
	second, _ := strconv.ParseUint(sequence, 10, 64)
	return first, second
}
