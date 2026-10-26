// Package rtc turns one phone's H.264 stream into a WebRTC track.
//
// One encoder feeds many viewers, and the encoder only runs while somebody is
// watching: scrcpy-server holds a MediaProjection on the phone, so leaving it
// running with no viewer drains the battery for nothing.
package rtc

import (
	"context"
	"errors"
	"log"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"

	"github.com/blade-hq/blade-agent/mobiled/internal/capture"
)

// Options are the per-device media knobs.
type Options struct {
	Serial string
	// ServerPath is the host path of scrcpy-server.
	ServerPath string
	// MaxSize, MaxFPS and BitrateMbps are passed to the phone's encoder.
	MaxSize     int
	MaxFPS      int
	BitrateMbps int
	// UDPPortMin/Max bound the ICE ephemeral port range so a deployment can
	// open a predictable window.
	UDPPortMin uint16
	UDPPortMax uint16
	// PacketDuration is the sample duration used when the encoder timestamp is
	// unusable.
	PacketDuration time.Duration
}

// connectTimeout bounds how long a viewer may sit in Connecting. A viewer that
// never completes ICE would otherwise pin the encoder alive.
const connectTimeout = 15 * time.Second

// Relay owns one device's video pipeline.
type Relay struct {
	opts Options
	// NewSource starts an encoder session. Injected so tests do not need a
	// phone; production always uses capture.Start.
	NewSource func(ctx context.Context) (*capture.Source, error)

	mu       sync.Mutex
	started  bool
	cancel   context.CancelFunc
	source   *capture.Source
	startErr error

	subs map[*viewer]struct{}
	// screenSinks 是直接走 WebSocket 看画面的观众（UDP 打不通时的通道）。
	screenSinks   map[ScreenSink]struct{}
	parameterSets []byte
	lastKeyframe  []byte
	lastFrameAt   time.Time
	width, height int
	codec         string
	// viewersTotal is a monotonic counter for diagnostics.
	viewersTotal int
}

// viewer is one WebRTC peer plus its track writer.
type viewer struct {
	peer  *webrtc.PeerConnection
	track *webrtc.TrackLocalStaticSample
	quit  chan struct{}
	once  sync.Once
	// onConnected stops the handshake timer.
	onConnected func()
}

func (v *viewer) close() { v.once.Do(func() { close(v.quit) }) }

// New builds a relay for one device.
func New(opts Options) *Relay {
	if opts.PacketDuration == 0 {
		opts.PacketDuration = 20 * time.Millisecond
	}
	r := &Relay{opts: opts, subs: make(map[*viewer]struct{})}
	r.NewSource = func(ctx context.Context) (*capture.Source, error) {
		return capture.Start(ctx, capture.Config{
			Serial:      opts.Serial,
			MaxSize:     opts.MaxSize,
			MaxFPS:      opts.MaxFPS,
			BitrateMbps: opts.BitrateMbps,
			ServerPath:  opts.ServerPath,
		}, opts.ServerPath)
	}
	return r
}

// Address is the `adb -s` target this pipeline drives (the tunnel's loopback
// port), not the phone's serial number.
func (r *Relay) Address() string { return r.opts.Serial }

// StartSource launches the encoder once. Calling it while running is a no-op.
func (r *Relay) StartSource() error {
	r.mu.Lock()
	if r.started {
		r.mu.Unlock()
		return nil
	}
	r.mu.Unlock()

	ctx, cancel := context.WithCancel(context.Background())
	src, err := r.NewSource(ctx)
	if err != nil {
		cancel()
		r.mu.Lock()
		r.startErr = err
		r.mu.Unlock()
		return err
	}

	r.mu.Lock()
	r.started = true
	r.startErr = nil
	r.cancel = cancel
	r.source = src
	r.mu.Unlock()

	log.Printf("rtc: source started device=%s", r.opts.Serial)
	go func() {
		// Pump until the encoder stops for any reason.
		err := src.Frames(ctx, r.onFrame)
		if err != nil && !errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded) {
			log.Printf("rtc: source ended device=%s: %v", r.opts.Serial, err)
		}
		cancel()
		r.markStopped()
	}()
	return nil
}

// markStopped clears the per-session caches after the encoder exits.
//
// Keeping them would make the next viewer decode against SPS/PPS from a dead
// encoder.
func (r *Relay) markStopped() {
	r.mu.Lock()
	if r.source != nil {
		r.source.Stop()
	}
	r.started = false
	r.cancel = nil
	r.source = nil
	r.parameterSets = nil
	r.lastKeyframe = nil
	r.width, r.height = 0, 0
	r.codec = ""
	r.mu.Unlock()
}

// StopSource tears the encoder down. Used when the last viewer leaves.
func (r *Relay) StopSource() {
	r.mu.Lock()
	cancel := r.cancel
	src := r.source
	r.mu.Unlock()
	if cancel != nil {
		log.Printf("rtc: stopping source, no viewers left device=%s", r.opts.Serial)
		cancel()
	}
	if src != nil {
		src.Stop()
	}
}

// onFrame folds capture frames into the shared encoder state and fans them out.
func (r *Relay) onFrame(frame capture.Frame) {
	r.mu.Lock()
	r.lastFrameAt = time.Now()
	if r.source != nil && r.codec == "" {
		r.width, r.height = r.source.Size()
		r.codec = r.source.Codec()
	}
	if frame.Config {
		// SPS/PPS arrive out of band. Cache them and prepend to the next key
		// frame: a decoder needs the parameter sets in the bitstream.
		first := len(r.parameterSets) == 0
		r.parameterSets = append([]byte(nil), frame.Data...)
		width, height, codec := r.width, r.height, r.codec
		params := append([]byte(nil), r.parameterSets...)
		r.mu.Unlock()
		if first {
			// MSE 的观众要 moov 才能开始放，而 moov 必须有 SPS/PPS。参数集
			// 是采集跑起来之后才到的，所以在这里补发一次——AddScreenSink
			// 那一刻它们通常还是空的。
			r.notifyFormat(params, width, height, codec)
		}
		return
	}
	data := frame.Data
	if frame.KeyFrame {
		data = capture.JoinParameterSets(r.parameterSets, frame.Data)
		r.lastKeyframe = data
	}
	r.mu.Unlock()

	r.broadcast(data, frame.Duration)
	r.broadcastScreen(data, frame.KeyFrame, frame.Duration)
}

// broadcast writes one frame to every connected viewer.
func (r *Relay) broadcast(frame []byte, dur time.Duration) {
	r.mu.Lock()
	subs := make([]*viewer, 0, len(r.subs))
	for v := range r.subs {
		subs = append(subs, v)
	}
	r.mu.Unlock()

	for _, v := range subs {
		select {
		case <-v.quit:
			continue
		default:
		}
		if err := v.track.WriteSample(mediaSample(frame, dur)); err != nil {
			log.Printf("rtc: write sample: %v", err)
			r.RemoveViewer(v)
		}
	}
}

// AddViewer registers a peer and primes it with the most recent key frame.
func (r *Relay) AddViewer(v *viewer) {
	r.mu.Lock()
	// A decoder cannot start mid-GOP, so hand the newcomer the last keyframe
	// instead of making it wait for the next one.
	if len(r.lastKeyframe) > 0 {
		_ = v.track.WriteSample(mediaSample(r.lastKeyframe, r.opts.PacketDuration))
	}
	r.subs[v] = struct{}{}
	r.viewersTotal++
	total := len(r.subs)
	size := r.width
	height := r.height
	r.mu.Unlock()
	log.Printf("rtc: viewer added device=%s total=%d size=%dx%d", r.opts.Serial, total, size, height)
}

// RemoveViewer releases a peer and stops the encoder when nobody is watching.
func (r *Relay) RemoveViewer(v *viewer) {
	r.mu.Lock()
	_, present := r.subs[v]
	delete(r.subs, v)
	last := present && len(r.subs) == 0
	r.mu.Unlock()

	if !present {
		// The state callback, the handshake timer and the write path can all
		// report the same dead viewer. Only the first one may run teardown,
		// otherwise a second call would stop a source a new viewer just started.
		return
	}
	v.close()
	_ = v.peer.Close()
	if last {
		r.StopSource()
	}
}

// Snapshot is the status of one device's pipeline.
type Snapshot struct {
	// Running is true while an encoder session exists in this process.
	Running bool
	// LastFrameAgoMs is the age of the newest frame, or -1 when none arrived.
	LastFrameAgoMs int64
	// Viewers is the number of connected peers.
	Viewers int
	// Width and Height are the current capture size.
	Width  int
	Height int
	// Codec is the negotiated codec name.
	Codec string
	// StartError is the reason the last start attempt failed, if any.
	StartError string
}

// Status reports the pipeline state without touching the phone.
func (r *Relay) Status() Snapshot {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := Snapshot{
		Running: r.started,
		Viewers: len(r.subs),
		Width:   r.width,
		Height:  r.height,
		Codec:   r.codec,
	}
	if r.startErr != nil {
		out.StartError = r.startErr.Error()
	}
	if r.lastFrameAt.IsZero() {
		out.LastFrameAgoMs = -1
	} else {
		out.LastFrameAgoMs = time.Since(r.lastFrameAt).Milliseconds()
	}
	return out
}

// ViewerCount is only what the status endpoint needs.
func (r *Relay) ViewerCount() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.subs)
}

// Close tears the pipeline down at shutdown.
func (r *Relay) Close() {
	r.mu.Lock()
	subs := make([]*viewer, 0, len(r.subs))
	for v := range r.subs {
		subs = append(subs, v)
	}
	r.mu.Unlock()
	for _, v := range subs {
		r.RemoveViewer(v)
	}
	r.StopSource()
}
