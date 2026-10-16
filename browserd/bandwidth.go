package main

import (
	"sync"
	"time"
)

const (
	frameBWPerViewerBytesPerSec = 8_000_000
	frameBWMaxTotalBytesPerSec  = 20_000_000
	frameBWBurstBytes           = 5_000_000
)

func currentFrameBWRate() float64 {
	n := viewers.Load()
	if n < 1 {
		n = 1
	}
	rate := float64(n) * frameBWPerViewerBytesPerSec
	if rate > frameBWMaxTotalBytesPerSec {
		rate = frameBWMaxTotalBytesPerSec
	}
	return rate
}

type tokenBucket struct {
	mu       sync.Mutex
	tokens   float64
	capacity float64
	rateFunc func() float64
	last     time.Time
}

func newTokenBucket(rateFunc func() float64, capacity float64) *tokenBucket {
	return &tokenBucket{tokens: capacity, capacity: capacity, rateFunc: rateFunc, last: time.Now()}
}

func (b *tokenBucket) consume(n int, cancel <-chan struct{}) bool {
	need := float64(n)
	waitFor := need
	if waitFor > b.capacity {
		waitFor = b.capacity
	}
	for {
		select {
		case <-cancel:
			return false
		default:
		}
		rate := b.rateFunc()
		b.mu.Lock()
		now := time.Now()
		b.tokens += now.Sub(b.last).Seconds() * rate
		if b.tokens > b.capacity {
			b.tokens = b.capacity
		}
		b.last = now
		if b.tokens >= waitFor {
			b.tokens -= need
			b.mu.Unlock()
			return true
		}
		wait := time.Duration((waitFor - b.tokens) / rate * float64(time.Second))
		b.mu.Unlock()
		if wait > 200*time.Millisecond {
			wait = 200 * time.Millisecond
		}
		select {
		case <-cancel:
			return false
		case <-time.After(wait):
		}
	}
}

func (b *tokenBucket) adjust(delta int) {
	b.mu.Lock()
	b.tokens -= float64(delta)
	b.mu.Unlock()
}

var frameBandwidth = newTokenBucket(currentFrameBWRate, frameBWBurstBytes)
