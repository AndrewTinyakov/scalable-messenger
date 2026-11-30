package monitoring

import (
	"github.com/prometheus/client_golang/prometheus"

	"messenger/ws/internal/latest"
)

var latestOutcomes = []latest.Outcome{
	latest.OutcomeFrame, latest.OutcomeLeading, latest.OutcomeTrailing, latest.OutcomeDeferred, latest.OutcomeSkipped,
	latest.OutcomeOversize, latest.OutcomeRevoked, latest.OutcomeClosed, latest.OutcomeGap, latest.OutcomeFeedLost,
	latest.OutcomeLeaseExpired, latest.OutcomeAuthRetry, latest.OutcomeStale,
}

type LatestMetrics struct {
	latest *prometheus.CounterVec
}

func newLatestMetrics(registry *prometheus.Registry) *LatestMetrics {
	m := &LatestMetrics{latest: prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "messenger_ws_latest_total",
		Help: "Latest subscription work by outcome: frames written, items by trigger, skipped values, stale items, dropped oversize data, removals, pauses and authorization retries.",
	}, []string{"outcome"})}
	for _, outcome := range latestOutcomes {
		m.latest.WithLabelValues(string(outcome))
	}
	registry.MustRegister(m.latest)
	return m
}

func (m *LatestMetrics) ObserveLatest(outcome latest.Outcome, count int) {
	if count > 0 {
		m.latest.WithLabelValues(string(outcome)).Add(float64(count))
	}
}
