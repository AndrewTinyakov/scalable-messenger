package latest

import (
	"errors"
	"slices"
	"time"

	"messenger/ws/internal/backoff"
)

const authorizationRetrySpread = 0.2

type AuthRequest struct {
	ID         uint64
	Subscriber Subscriber
	Channels   []string
}

type pendingAuthorization struct {
	subscriber *subscriber
	entries    []authorizationEntry
}

type authorizationEntry struct {
	sub        *subscription
	generation uint64
}

func (e *Engine) queueLocked(sub *subscription) {
	sub.authRequest = 0
	if !sub.authQueued {
		sub.authQueued = true
		sub.subscriber.authQueue[sub] = struct{}{}
	}
}

func (e *Engine) dispatchLocked(s *subscriber, now time.Time) {
	if e.state == engineClosed || s.inFlight != 0 || len(s.authQueue) == 0 || now.Before(s.retryAt) {
		return
	}
	request := &pendingAuthorization{subscriber: s}
	channels := make([]string, 0, len(s.authQueue))
	for sub := range s.authQueue {
		if sub.channel.feedState != feedReady {
			continue
		}
		request.entries = append(request.entries, authorizationEntry{sub: sub, generation: sub.channel.generation})
		channels = append(channels, sub.channel.name)
	}
	if len(channels) == 0 {
		return
	}
	e.nextAuth++
	id := e.nextAuth
	for _, entry := range request.entries {
		delete(s.authQueue, entry.sub)
		entry.sub.authQueued = false
		entry.sub.authRequest = id
	}
	s.inFlight = id
	e.auths[id] = request
	slices.Sort(channels)
	e.runtime.Authorize(AuthRequest{ID: id, Subscriber: s.sink, Channels: channels})
}

func (e *Engine) CompleteAuthorization(id uint64, authorized map[string]bool, err error, now time.Time) {
	e.mu.Lock()
	defer e.mu.Unlock()
	request := e.auths[id]
	if request == nil {
		return
	}
	delete(e.auths, id)
	s := request.subscriber
	if s.inFlight == id {
		s.inFlight = 0
	}
	if err != nil && !errors.Is(err, ErrDenied) {
		for _, entry := range request.entries {
			if entry.sub.authRequest == id && entry.sub.state != subscriptionRemoved {
				e.queueLocked(entry.sub)
			}
		}
		s.retryDelay = min(max(2*s.retryDelay, e.config.RetryMin), e.config.RetryMax)
		s.retryAt = now.Add(backoff.Jitter(s.retryDelay, authorizationRetrySpread, e.random))
		e.observer.ObserveLatest(OutcomeAuthRetry, 1)
		return
	}
	s.retryDelay, s.retryAt = 0, time.Time{}
	var ready []*subscription
	for _, entry := range request.entries {
		sub := entry.sub
		if sub.authRequest != id || sub.state == subscriptionRemoved {
			continue
		}
		sub.authRequest = 0
		if sub.channel.generation != entry.generation || sub.channel.feedState != feedReady {
			if sub.channel.feedState == feedReady {
				e.queueLocked(sub)
			}
			continue
		}
		if err != nil || !authorized[sub.channel.name] {
			e.removeLocked(sub, ReasonRevoked)
			continue
		}
		e.setStateLocked(sub, subscriptionActive)
		sub.authorizedAt = now
		if sub.behind() {
			if sub.sentAt.IsZero() || now.Sub(sub.sentAt) >= sub.window {
				ready = append(ready, sub)
			} else {
				e.scheduleLocked(sub, now)
			}
		}
	}
	if len(ready) > 0 {
		e.flushLocked(s, ready, now, OutcomeLeading)
	}
	if e.subscribers[s.sink] == s {
		e.dispatchLocked(s, now)
	}
}
