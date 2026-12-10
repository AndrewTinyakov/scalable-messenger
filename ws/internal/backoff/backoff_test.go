package backoff

import (
	"testing"
	"time"
)

func fixed(value float64) Source { return func() float64 { return value } }

func TestPolicyDoublesToItsCap(t *testing.T) {
	policy := Policy{Initial: 250 * time.Millisecond, Max: 5 * time.Second, Spread: 0.2}
	want := []time.Duration{250 * time.Millisecond, 500 * time.Millisecond, time.Second, 2 * time.Second, 4 * time.Second, 5 * time.Second, 5 * time.Second}
	for attempt, expected := range want {
		if got := policy.Delay(attempt, fixed(0.5)); got != expected {
			t.Fatalf("attempt %d delay = %s, want %s", attempt, got, expected)
		}
	}
	if got := policy.Delay(1<<30, fixed(0.5)); got != 5*time.Second {
		t.Fatalf("large attempt delay = %s", got)
	}
}

func TestJitterStaysWithinItsSpread(t *testing.T) {
	cases := []struct {
		sample float64
		want   time.Duration
	}{
		{0, 8 * time.Second},
		{0.5, 10 * time.Second},
		{1, 12 * time.Second},
		{-3, 8 * time.Second},
		{7, 12 * time.Second},
	}
	for _, c := range cases {
		if got := Jitter(10*time.Second, 0.2, fixed(c.sample)); got != c.want {
			t.Fatalf("Jitter(sample %v) = %s, want %s", c.sample, got, c.want)
		}
	}
}

func TestUniformSamplesTheUnitInterval(t *testing.T) {
	for range 1000 {
		if sample := Uniform(); sample < 0 || sample >= 1 {
			t.Fatalf("sample = %v", sample)
		}
	}
}
