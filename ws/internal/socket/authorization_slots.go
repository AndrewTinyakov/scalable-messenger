package socket

import (
	"context"
	"errors"
	"time"

	"messenger/ws/internal/monitoring"
)

type authorizationSlots struct {
	all     chan struct{}
	latest  chan struct{}
	metrics *monitoring.Metrics
}

func reservedSubscriptionSlots(limit int) int {
	if limit < 2 {
		return 0
	}
	return max(1, limit/4)
}

func newAuthorizationSlots(limit int, metrics *monitoring.Metrics) *authorizationSlots {
	latestLimit := limit - reservedSubscriptionSlots(limit)
	metrics.SetCapacity(monitoring.CapacityAuthorizationSlots, limit)
	metrics.SetCapacity(monitoring.CapacityLatestAuthorizationSlots, latestLimit)
	return &authorizationSlots{all: make(chan struct{}, limit), latest: make(chan struct{}, latestLimit), metrics: metrics}
}

func (slots *authorizationSlots) trySubscription(path monitoring.AuthorizationPath) (func(), bool) {
	select {
	case slots.all <- struct{}{}:
		return slots.hold(path, func() { <-slots.all }), true
	default:
		return nil, false
	}
}

func (slots *authorizationSlots) awaitLatest(ctx context.Context) (func(), error) {
	started := time.Now()
	select {
	case slots.latest <- struct{}{}:
	case <-ctx.Done():
		return nil, slots.latestWaitFailed(ctx, started)
	}
	select {
	case slots.all <- struct{}{}:
	case <-ctx.Done():
		<-slots.latest
		return nil, slots.latestWaitFailed(ctx, started)
	}
	if ctx.Err() != nil {
		<-slots.all
		<-slots.latest
		return nil, slots.latestWaitFailed(ctx, started)
	}
	slots.metrics.ObserveLatestAuthorizationSlotWait(time.Since(started), monitoring.AuthorizationSlotAcquired)
	return slots.hold(monitoring.AuthorizationPathLatest, func() {
		<-slots.all
		<-slots.latest
	}), nil
}

func (slots *authorizationSlots) latestWaitFailed(ctx context.Context, started time.Time) error {
	result := monitoring.AuthorizationSlotCancelled
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		result = monitoring.AuthorizationSlotExpired
	}
	slots.metrics.ObserveLatestAuthorizationSlotWait(time.Since(started), result)
	return ctx.Err()
}

func (slots *authorizationSlots) hold(path monitoring.AuthorizationPath, release func()) func() {
	slots.metrics.AcquireAuthorizationSlot(path)
	acquired := time.Now()
	return func() {
		slots.metrics.ReleaseAuthorizationSlot(path, time.Since(acquired))
		release()
	}
}
