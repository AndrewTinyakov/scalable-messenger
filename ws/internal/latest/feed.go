package latest

import "time"

type Control uint8

const (
	ControlNone Control = iota
	ControlRevoke
	ControlClose
)

type Update struct {
	Epoch            string
	StreamID         string
	PreviousStreamID string
	Data             []byte
	Control          Control
	UserIDs          []string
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

func (e *Engine) FeedReady(name string, feed uint64, now time.Time) {
	e.mu.Lock()
	defer e.mu.Unlock()
	ch := e.currentFeedLocked(name, feed)
	if ch == nil || ch.feedState == feedReady {
		return
	}
	ch.feedState = feedReady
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
	ch.epoch, ch.streamID = "", ""
	e.pauseLocked(ch, OutcomeFeedLost)
}

func (e *Engine) pauseLocked(ch *channel, cause Outcome) {
	ch.generation++
	paused := 0
	for sub := range ch.subscriptions {
		if sub.state == subscriptionActive {
			sub.state = subscriptionPaused
			sub.due = 0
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
	if ch.epoch != "" && (update.Epoch != ch.epoch || update.PreviousStreamID != ch.streamID) {
		e.pauseLocked(ch, OutcomeGap)
		e.reauthorizeLocked(ch, now)
	}
	ch.epoch, ch.streamID = update.Epoch, update.StreamID
	switch update.Control {
	case ControlRevoke:
		revoked := make(map[string]bool, len(update.UserIDs))
		for _, id := range update.UserIDs {
			revoked[id] = true
		}
		for sub := range ch.subscriptions {
			if revoked[sub.subscriber.sink.UserID()] {
				e.removeLocked(sub, ReasonRevoked)
			}
		}
		return
	case ControlClose:
		for sub := range ch.subscriptions {
			e.removeLocked(sub, ReasonClosed)
		}
		return
	}
	if len(update.Data) == 0 {
		return
	}
	if len(update.Data) > e.config.MaxDataBytes {
		e.observer.ObserveLatest(OutcomeOversize, 1)
		return
	}
	ch.counter++
	ch.data = update.Data
	ready := make(map[*subscriber][]*subscription)
	for sub := range ch.subscriptions {
		if sub.state != subscriptionActive || sub.due != 0 {
			continue
		}
		if now.Sub(sub.sentAt) >= sub.window {
			ready[sub.subscriber] = append(ready[sub.subscriber], sub)
		} else {
			e.scheduleLocked(sub, now)
		}
	}
	for s, subs := range ready {
		e.flushLocked(s, subs, now, OutcomeLeading)
	}
}
