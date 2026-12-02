package monitoring

import (
	"time"

	"github.com/prometheus/client_golang/prometheus"
)

type AuthorizationPath string

const (
	AuthorizationPathSubscribe            AuthorizationPath = "subscribe"
	AuthorizationPathSubscribeManyInitial AuthorizationPath = "subscribe_many_initial"
	AuthorizationPathSubscribeManyFinal   AuthorizationPath = "subscribe_many_final"
	AuthorizationPathLatest               AuthorizationPath = "latest"
)

var authorizationPaths = [...]AuthorizationPath{AuthorizationPathSubscribe, AuthorizationPathSubscribeManyInitial, AuthorizationPathSubscribeManyFinal, AuthorizationPathLatest}

type AuthorizationSlotWait string

const (
	AuthorizationSlotAcquired  AuthorizationSlotWait = "acquired"
	AuthorizationSlotExpired   AuthorizationSlotWait = "expired"
	AuthorizationSlotCancelled AuthorizationSlotWait = "cancelled"
)

const (
	CapacityAuthorizationSlots       CapacityResource = "authorization_slots"
	CapacityLatestAuthorizationSlots CapacityResource = "latest_authorization_slots"
)

type AuthorizationSlotMetrics struct {
	held       *prometheus.GaugeVec
	hold       *prometheus.HistogramVec
	latestWait *prometheus.HistogramVec
}

func newAuthorizationSlotMetrics(registry *prometheus.Registry) *AuthorizationSlotMetrics {
	m := &AuthorizationSlotMetrics{
		held: prometheus.NewGaugeVec(prometheus.GaugeOpts{
			Name: "messenger_ws_authorization_slots_held",
			Help: "Gateway authorization slots currently held, by authorization path.",
		}, []string{"path"}),
		hold: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "messenger_ws_authorization_slot_hold_seconds",
			Help:    "Time an authorization path held a gateway authorization slot, from acquisition to release.",
			Buckets: latencyBuckets,
		}, []string{"path"}),
		latestWait: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "messenger_ws_latest_authorization_slot_wait_seconds",
			Help:    "Time latest channel authorization waited for a gateway authorization slot, by result.",
			Buckets: latencyBuckets,
		}, []string{"result"}),
	}
	registry.MustRegister(m.held, m.hold, m.latestWait)
	for _, path := range authorizationPaths {
		m.held.WithLabelValues(string(path))
		m.hold.WithLabelValues(string(path))
	}
	for _, result := range [...]AuthorizationSlotWait{AuthorizationSlotAcquired, AuthorizationSlotExpired, AuthorizationSlotCancelled} {
		m.latestWait.WithLabelValues(string(result))
	}
	return m
}

func (m *AuthorizationSlotMetrics) AcquireAuthorizationSlot(path AuthorizationPath) {
	m.held.WithLabelValues(string(path)).Inc()
}

func (m *AuthorizationSlotMetrics) ReleaseAuthorizationSlot(path AuthorizationPath, held time.Duration) {
	m.held.WithLabelValues(string(path)).Dec()
	m.hold.WithLabelValues(string(path)).Observe(held.Seconds())
}

func (m *AuthorizationSlotMetrics) ObserveLatestAuthorizationSlotWait(waited time.Duration, result AuthorizationSlotWait) {
	m.latestWait.WithLabelValues(string(result)).Observe(waited.Seconds())
}
