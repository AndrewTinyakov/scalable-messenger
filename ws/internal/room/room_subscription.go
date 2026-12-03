package room

import (
	"context"
	"math/rand/v2"
	"time"

	"messenger/ws/internal/monitoring"
)

func subscriptionRetryDelay(attempt int) time.Duration {
	if attempt > 5 {
		attempt = 5
	}
	ceiling := min(time.Second<<attempt, 30*time.Second)
	return ceiling/2 + time.Duration(rand.Int64N(int64(ceiling/2)))
}

func (r *Rooms) listen(ctx context.Context, entry *localRoom) {
	defer r.wg.Done()
	listener, err := r.redis.Subscribe(ctx, entry.name)
	var epoch, last string
	if err == nil {
		epoch, last, err = r.redis.Tail(ctx, entry.name)
	}
	entry.mu.Lock()
	entry.err = err
	entry.epoch, entry.lastID = epoch, last
	if err == nil {
		entry.lastPositionAt = time.Now()
	}
	close(entry.ready)
	entry.mu.Unlock()
	if err != nil {
		if listener != nil {
			listener.Close()
		}
		r.logger.Error("subscribe room", "room", entry.name, "error", err)
		return
	}
	defer func() {
		if listener != nil {
			_ = listener.Close()
		}
	}()
	for {
		live, err := listener.Receive(ctx)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			recovered := r.loseFeed(entry, err)
			_ = listener.Close()
			listener = r.resubscribe(ctx, entry)
			r.finishRecovery(entry, recovered, ctx.Err())
			if listener == nil {
				return
			}
			continue
		}
		r.handleLiveRoom(ctx, entry, live)
	}
}

func (r *Rooms) resubscribe(ctx context.Context, entry *localRoom) roomFeed {
	attempt := 0
	for {
		if ctx.Err() != nil {
			return nil
		}
		timer := time.NewTimer(subscriptionRetryDelay(attempt))
		if attempt < 5 {
			attempt++
		}
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return nil
		}
		next, subscribeErr := r.redis.Subscribe(ctx, entry.name)
		if subscribeErr != nil {
			continue
		}
		sampledAfter := r.markPosition(entry)
		epoch, last, tailErr := r.redis.Tail(ctx, entry.name)
		if tailErr != nil {
			_ = next.Close()
			continue
		}
		r.reconcileAfterResubscribe(ctx, entry, sampledAfter, epoch, last)
		return next
	}
}

type positionMark struct {
	ready      chan struct{}
	epoch      string
	last       string
	lastLiveAt time.Time
}

func (r *Rooms) markPosition(entry *localRoom) positionMark {
	entry.mu.Lock()
	defer entry.mu.Unlock()
	return positionMark{ready: entry.ready, epoch: entry.epoch, last: entry.lastID, lastLiveAt: entry.lastLiveAt}
}

func (r *Rooms) reconcileAfterResubscribe(ctx context.Context, entry *localRoom, sampledAfter positionMark, epoch, last string) {
	entry.positionMu.Lock()
	defer entry.positionMu.Unlock()
	current, oldEpoch, oldLast := r.roomPosition(entry.name)
	if current != entry {
		return
	}
	entry.mu.Lock()
	if entry.ready != sampledAfter.ready {
		entry.mu.Unlock()
		return
	}
	entry.lastPositionAt = time.Now()
	moved := entry.epoch != sampledAfter.epoch || entry.lastID != sampledAfter.last || !entry.lastLiveAt.Equal(sampledAfter.lastLiveAt)
	entry.mu.Unlock()
	if moved && oldEpoch == epoch && !streamAfter(last, oldLast) {
		return
	}
	r.reconcileRoomPosition(ctx, entry, sampledAfter.ready, oldEpoch, oldLast, epoch, last)
}

func (r *Rooms) loseFeed(entry *localRoom, cause error) chan struct{} {
	entry.mu.Lock()
	if entry.state == roomRetired {
		entry.mu.Unlock()
		return nil
	}
	recovered := make(chan struct{})
	entry.ready = recovered
	targets := entry.targetsLocked(true)
	entry.mu.Unlock()
	r.failTargets(entry.name, targets, monitoring.RoomFeedStopped, cause)
	return recovered
}

func (r *Rooms) finishRecovery(entry *localRoom, recovered chan struct{}, abandoned error) {
	if recovered == nil {
		return
	}
	entry.mu.Lock()
	if abandoned != nil && entry.ready == recovered {
		entry.err = abandoned
	}
	entry.mu.Unlock()
	close(recovered)
}
