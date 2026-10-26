package capture

import (
	"bytes"
	"context"
	"encoding/binary"
	"io"
	"net"
	"testing"
	"time"
)

// buildStream assembles a scrcpy-style stream: preamble, a config packet
// (SPS/PPS), then a key frame and a delta frame.
func buildStream(t *testing.T) []byte {
	t.Helper()
	var buf bytes.Buffer

	preamble := make([]byte, 64+4+12)
	copy(preamble[:64], []byte("Pixel 8"))
	copy(preamble[64:68], []byte("h264"))
	binary.BigEndian.PutUint32(preamble[72:76], 1080)
	binary.BigEndian.PutUint32(preamble[76:80], 2400)
	buf.Write(preamble)

	packet := func(flags uint64, pts uint64, payload []byte) {
		header := make([]byte, 12)
		binary.BigEndian.PutUint64(header[:8], pts|flags)
		binary.BigEndian.PutUint32(header[8:12], uint32(len(payload)))
		buf.Write(header)
		buf.Write(payload)
	}

	const (
		flagConfig   = uint64(1) << 62
		flagKeyFrame = uint64(1) << 61
	)
	packet(flagConfig, 0, []byte("SPSPPS"))
	packet(flagKeyFrame, 1000, []byte("IDR"))
	packet(0, 34000, []byte("DELTA"))
	return buf.Bytes()
}

func newTestSource(stream []byte) *Source {
	pr, pw := io.Pipe()
	go func() {
		_, _ = pw.Write(stream)
		_ = pw.Close()
	}()
	src := &Source{conn: pr}
	if err := src.readPreamble(); err != nil {
		panic(err)
	}
	return src
}

func TestFramesSplitsConfigAndKeyFrames(t *testing.T) {
	src := newTestSource(buildStream(t))
	w, h := src.Size()
	if w != 1080 || h != 2400 {
		t.Fatalf("unexpected size %dx%d", w, h)
	}
	if src.Codec() != "h264" || src.DeviceID() != "Pixel 8" {
		t.Fatalf("unexpected preamble codec=%q id=%q", src.Codec(), src.DeviceID())
	}

	var frames []Frame
	err := src.Frames(context.Background(), func(f Frame) { frames = append(frames, f) })
	if err != nil && err != io.EOF {
		t.Fatalf("frames: %v", err)
	}
	if len(frames) != 3 {
		t.Fatalf("want 3 frames, got %d", len(frames))
	}
	if !frames[0].Config || string(frames[0].Data) != "SPSPPS" {
		t.Fatalf("first packet should be the config packet: %+v", frames[0])
	}
	if !frames[1].KeyFrame || string(frames[1].Data) != "IDR" {
		t.Fatalf("second packet should be the key frame: %+v", frames[1])
	}
	if frames[2].KeyFrame || string(frames[2].Data) != "DELTA" {
		t.Fatalf("third packet should be a delta frame: %+v", frames[2])
	}
}

func TestFramesHonoursContextCancel(t *testing.T) {
	// A net.Pipe conn, not io.Pipe: cancellation has to interrupt the blocked
	// read through SetReadDeadline, which io.Pipe does not support.
	a, b := net.Pipe()
	defer a.Close()
	defer b.Close()
	src := &Source{conn: a}
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(20 * time.Millisecond)
		cancel()
	}()
	done := make(chan error, 1)
	go func() { done <- src.Frames(ctx, func(Frame) {}) }()
	select {
	case err := <-done:
		if err == nil {
			t.Fatalf("expected a context error")
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("cancel did not interrupt the blocked read")
	}
}

func TestDurationFromPTS(t *testing.T) {
	const fallback = 20 * time.Millisecond
	if got := DurationFromPTS(0, 0); got != fallback {
		t.Fatalf("no previous pts should fall back, got %v", got)
	}
	if got := DurationFromPTS(33000, 0); got != fallback {
		t.Fatalf("first frame should fall back, got %v", got)
	}
	if got := DurationFromPTS(66000, 33000); got != 33*time.Millisecond {
		t.Fatalf("want 33ms, got %v", got)
	}
	// Non-monotonic timestamps must not produce a negative duration.
	if got := DurationFromPTS(1000, 5000); got != fallback {
		t.Fatalf("backwards pts should fall back, got %v", got)
	}
	// A gap longer than half a second is treated as a stall, not as a frame
	// duration: otherwise the browser renders one frame for seconds.
	if got := DurationFromPTS(2_000_000, 0); got != fallback {
		t.Fatalf("huge gap should fall back, got %v", got)
	}
}

func TestJoinParameterSets(t *testing.T) {
	params := []byte("SPSPPS")
	frame := []byte("IDR")
	joined := JoinParameterSets(params, frame)
	if string(joined) != "SPSPPSIDR" {
		t.Fatalf("unexpected join: %q", joined)
	}
	// Already-prefixed frames must not be doubled.
	again := JoinParameterSets(params, joined)
	if string(again) != "SPSPPSIDR" {
		t.Fatalf("double prefix: %q", again)
	}
	if got := JoinParameterSets(nil, frame); string(got) != "IDR" {
		t.Fatalf("no params should return the frame: %q", got)
	}
}

func TestServerArgsFramingFlags(t *testing.T) {
	args := serverArgs(Config{MaxSize: 1280, MaxFPS: 30, BitrateMbps: 4}, "4.1", "abcd1234")
	joined := ""
	for _, a := range args {
		joined += a + " "
	}
	for _, want := range []string{
		"send_frame_meta=true",
		"cleanup=true",
		"scid=abcd1234",
		"video_bit_rate=4000000",
		"max_size=1280",
	} {
		if !bytes.Contains([]byte(joined), []byte(want)) {
			t.Fatalf("missing %q in %q", want, joined)
		}
	}
}
