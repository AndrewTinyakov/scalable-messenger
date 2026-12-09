package monitoring

import "github.com/prometheus/client_golang/prometheus"

type PresenceAuthorizationOperation string

const (
	PresenceVisibilityCheck PresenceAuthorizationOperation = "visibility"
	PresenceOnlineRoster    PresenceAuthorizationOperation = "online_count_roster"
)

type PresenceAuthorizationResult string

const (
	PresenceAuthorizationMiss      PresenceAuthorizationResult = "miss"
	PresenceAuthorizationCoalesced PresenceAuthorizationResult = "coalesced"
	PresenceAuthorizationHit       PresenceAuthorizationResult = "hit"
)

type PresenceMetrics struct {
	PresenceWatches    prometheus.Gauge
	PresenceSubjects   prometheus.Gauge
	PresenceEvents     *prometheus.CounterVec
	PresenceResyncs    *prometheus.CounterVec
	PresenceDeliveries prometheus.Counter
	authorization      *prometheus.CounterVec
}

func (m *PresenceMetrics) RecordPresenceAuthorization(operation PresenceAuthorizationOperation, result PresenceAuthorizationResult) {
	m.authorization.WithLabelValues(string(operation), string(result)).Inc()
}

func newPresenceMetrics(registry *prometheus.Registry) *PresenceMetrics {
	m := &PresenceMetrics{
		PresenceWatches:    prometheus.NewGauge(prometheus.GaugeOpts{Name: "messenger_ws_presence_watches", Help: "Sockets on this node that watch presence."}),
		PresenceSubjects:   prometheus.NewGauge(prometheus.GaugeOpts{Name: "messenger_ws_presence_subjects", Help: "Distinct users this node tracks for local watchers."}),
		PresenceEvents:     prometheus.NewCounterVec(prometheus.CounterOpts{Name: "messenger_ws_presence_events_total", Help: "Presence transitions received from Redis, by whether a local socket wanted them."}, []string{"result"}),
		PresenceResyncs:    prometheus.NewCounterVec(prometheus.CounterOpts{Name: "messenger_ws_presence_resyncs_total", Help: "Presence bucket reloads after a lost subscription or sequence gap."}, []string{"reason"}),
		PresenceDeliveries: prometheus.NewCounter(prometheus.CounterOpts{Name: "messenger_ws_presence_deliveries_total", Help: "Presence and online count frames queued to sockets."}),
		authorization:      prometheus.NewCounterVec(prometheus.CounterOpts{Name: "messenger_ws_presence_authorization_requests_total", Help: "Presence authorization requests by operation and whether they created a request group, coalesced with an identical request, or joined a roster batch."}, []string{"operation", "result"}),
	}
	registry.MustRegister(m.PresenceWatches, m.PresenceSubjects, m.PresenceEvents, m.PresenceResyncs, m.PresenceDeliveries, m.authorization)
	return m
}
