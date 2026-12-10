package backoff

import (
	"math/rand/v2"
	"time"
)

type Source func() float64

func Uniform() float64 { return rand.Float64() }

type Policy struct {
	Initial time.Duration
	Max     time.Duration
	Spread  float64
}

func (p Policy) Delay(attempt int, source Source) time.Duration {
	base := p.Initial
	for range max(attempt, 0) {
		if base >= p.Max/2 {
			base = p.Max
			break
		}
		base *= 2
	}
	return Jitter(min(base, p.Max), p.Spread, source)
}

func Jitter(delay time.Duration, spread float64, source Source) time.Duration {
	sample := min(max(source(), 0), 1)
	return time.Duration(float64(delay) * (1 + spread*(2*sample-1)))
}
