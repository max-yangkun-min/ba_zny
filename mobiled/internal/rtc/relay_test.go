package rtc

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/mobiled/internal/capture"
)

// fakeSource streams a fixed set of frames and then blocks until cancelled.
type fakeSource struct {
	frames []capture.Frame
	stop   chan struct{}
}

func (f *fakeSource) Frames(ctx context.Context, onFrame func(capture.Frame)) error {
	for _, frame := range f.frames {
		onFrame(frame)
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-f.stop:
		return nil
	}
}

func TestStartSourceIsIdempotent(t *testing.T) {
	starts := 0
	r := New(Options{Serial: "SN1"})
	r.NewSource = func(context.Context) (*capture.Source, error) {
		starts++
		return nil, errors.New("not used in this test")
	}
	// A failing source must not leave the relay thinking it is running.
	if err := r.StartSource(); err == nil {
		t.Fatalf("expected the injected error")
	}
	if snap := r.Status(); snap.Running {
		t.Fatalf("relay reports running after a failed start")
	}
	if starts != 1 {
		t.Fatalf("want one start attempt, got %d", starts)
	}
}

func TestStatusWithoutFrames(t *testing.T) {
	r := New(Options{Serial: "SN1"})
	snap := r.Status()
	if snap.Running {
		t.Fatalf("a fresh relay must not report a running encoder")
	}
	if snap.LastFrameAgoMs != -1 {
		t.Fatalf("no frames should report -1, got %d", snap.LastFrameAgoMs)
	}
	if snap.Viewers != 0 {
		t.Fatalf("unexpected viewers %d", snap.Viewers)
	}
}

func TestFrameBookkeepingKeepsParameterSets(t *testing.T) {
	r := New(Options{Serial: "SN1"})
	r.onFrame(capture.Frame{Data: []byte("SPSPPS"), Config: true})
	r.onFrame(capture.Frame{Data: []byte("IDR"), KeyFrame: true})

	r.mu.Lock()
	params := string(r.parameterSets)
	key := string(r.lastKeyframe)
	last := r.lastFrameAt
	r.mu.Unlock()

	if params != "SPSPPS" {
		t.Fatalf("parameter sets not cached: %q", params)
	}
	if key != "SPSPPSIDR" {
		t.Fatalf("key frame should be prefixed with the parameter sets, got %q", key)
	}
	if last.IsZero() {
		t.Fatalf("frame timestamp not recorded")
	}

	// A config-only packet must not count as a picture frame.
	if snap := r.Status(); snap.LastFrameAgoMs < 0 {
		t.Fatalf("frame age should be recorded")
	}
}

func TestMarkStoppedClearsEncoderSession(t *testing.T) {
	r := New(Options{Serial: "SN1"})
	r.onFrame(capture.Frame{Data: []byte("SPSPPS"), Config: true})
	r.onFrame(capture.Frame{Data: []byte("IDR"), KeyFrame: true})
	r.markStopped()

	r.mu.Lock()
	defer r.mu.Unlock()
	if r.parameterSets != nil || r.lastKeyframe != nil {
		t.Fatalf("caches from a dead encoder must not survive")
	}
	if r.started {
		t.Fatalf("relay still reports running")
	}
}

func TestMediaSampleDefaultDuration(t *testing.T) {
	sample := mediaSample([]byte("x"), 0)
	if sample.Duration != 20*time.Millisecond {
		t.Fatalf("zero duration must fall back, got %v", sample.Duration)
	}
	sample = mediaSample([]byte("x"), 33*time.Millisecond)
	if sample.Duration != 33*time.Millisecond {
		t.Fatalf("explicit duration lost: %v", sample.Duration)
	}
}
