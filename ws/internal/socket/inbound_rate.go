package socket

import (
	"time"
)

type inboundRate struct {
	framesPerSecond float64
	bytesPerSecond  float64
	frames          float64
	bytes           float64
	updated         time.Time
}

func newInboundRate(framesPerSecond, bytesPerSecond int, now time.Time) *inboundRate {
	return &inboundRate{
		framesPerSecond: float64(framesPerSecond), bytesPerSecond: float64(bytesPerSecond),
		frames: float64(framesPerSecond), bytes: float64(bytesPerSecond), updated: now,
	}
}

func (rate *inboundRate) reserve(size int, now time.Time) time.Duration {
	if elapsed := now.Sub(rate.updated).Seconds(); elapsed > 0 {
		rate.frames = min(rate.framesPerSecond, rate.frames+elapsed*rate.framesPerSecond)
		rate.bytes = min(rate.bytesPerSecond, rate.bytes+elapsed*rate.bytesPerSecond)
		rate.updated = now
	}
	rate.frames--
	rate.bytes -= float64(size)
	deficit := max(-rate.frames/rate.framesPerSecond, -rate.bytes/rate.bytesPerSecond, 0)
	return time.Duration(deficit * float64(time.Second))
}
