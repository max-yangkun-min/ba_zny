// Package capture turns one phone's screen into an H.264 access-unit stream.
//
// scrcpy-server is pushed onto the phone, started through app_process, and talks
// back over an adb reverse tunnel. No transcoding happens anywhere: the phone's
// hardware encoder produces H.264 and this package only splits the byte stream
// into access units and keeps the parameter sets that late joiners need.
package capture

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log"
	"math/rand"
	"net"
	"os"
	"os/exec"
	"strings"
	"time"
)

// DefaultServerPath is where the image keeps the scrcpy-server binary.
const DefaultServerPath = "/usr/local/lib/scrcpy-server"

// DeviceServerPath is where the binary is pushed on the phone. It is deleted
// when the session ends (cleanup=true), so it never accumulates.
const DeviceServerPath = "/data/local/tmp/scrcpy-server"

// Config holds the per-device capture knobs.
type Config struct {
	// Serial is the adb serial of the device to capture.
	Serial string
	// MaxSize is the longest edge in pixels.
	MaxSize int
	// MaxFPS is the capture frame rate cap.
	MaxFPS int
	// BitrateMbps is the encoder target bit rate.
	BitrateMbps int
	// ServerPath overrides the host path of scrcpy-server (SCRCPY_SERVER).
	ServerPath string
}

// Frame is one access unit ready for the RTP layer.
type Frame struct {
	Data []byte
	// KeyFrame is true when the access unit can start a decoder.
	KeyFrame bool
	// Duration is the gap to the previous frame, derived from the encoder's
	// presentation timestamp.
	Duration time.Duration
	// Config carries SPS/PPS rather than picture data.
	Config bool
}

// Source owns one scrcpy-server session.
//
// It is deliberately a single-use object: once the stream ends (the phone
// stopped encoding, the process died, the user revoked the consent dialog) the
// caller throws it away and starts a new one. Carrying cached parameter sets
// across encoder sessions is exactly the bug that makes the next viewer decode
// against dead SPS/PPS.
type Source struct {
	cfg Config

	cmd      *exec.Cmd
	conn     io.ReadCloser
	cleanup  func()
	exited   chan struct{}
	exitErr  error
	width    int
	height   int
	codec    string
	deviceID string
}

// ServerPath resolves the scrcpy-server binary the host holds.
func ServerPath(override string) (string, error) {
	candidates := []string{}
	if override != "" {
		candidates = append(candidates, override)
	}
	if env := strings.TrimSpace(os.Getenv("SCRCPY_SERVER")); env != "" {
		candidates = append(candidates, env)
	}
	candidates = append(candidates, DefaultServerPath)
	for _, path := range candidates {
		if st, err := os.Stat(path); err == nil && !st.IsDir() {
			return path, nil
		}
	}
	return "", errors.New("scrcpy-server not found; expected " + DefaultServerPath + " or SCRCPY_SERVER")
}

// Start pushes scrcpy-server, wires the reverse tunnel and waits for the
// encoder's first byte. It returns once the stream is connected.
func Start(ctx context.Context, cfg Config, serverPath string) (*Source, error) {
	if cfg.MaxSize == 0 {
		cfg.MaxSize = 1280
	}
	if cfg.MaxFPS == 0 {
		cfg.MaxFPS = 30
	}
	if cfg.BitrateMbps == 0 {
		cfg.BitrateMbps = 4
	}

	if err := pushServer(ctx, cfg.Serial, serverPath); err != nil {
		return nil, err
	}
	version, err := scrcpyVersion()
	if err != nil {
		return nil, err
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("listen: %w", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	scid := fmt.Sprintf("%08x", rand.Int31())
	sock := "scrcpy_" + scid

	// remote before local: adb reverse <remote> <local>.
	rev := adbCmd(ctx, cfg.Serial, "reverse", "localabstract:"+sock, fmt.Sprintf("tcp:%d", port))
	if out, err := rev.CombinedOutput(); err != nil {
		_ = ln.Close()
		return nil, fmt.Errorf("adb reverse: %v: %s", err, strings.TrimSpace(string(out)))
	}
	cleanupReverse := func() {
		// Detach from ctx on purpose: this runs while the session is being torn
		// down and the ctx is usually already cancelled.
		rm := adbCmd(context.Background(), cfg.Serial, "reverse", "--remove", "localabstract:"+sock)
		_ = rm.Run()
	}

	args := serverArgs(cfg, version, scid)
	cmd := adbCmd(ctx, cfg.Serial, args...)
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		_ = ln.Close()
		cleanupReverse()
		return nil, fmt.Errorf("start scrcpy-server: %w", err)
	}

	// 20s covers the consent dialog only if the user has already accepted the
	// capture prompt; the panel's retry path handles the slow case.
	_ = ln.(*net.TCPListener).SetDeadline(time.Now().Add(20 * time.Second))
	conn, err := ln.Accept()
	if err != nil {
		cleanupReverse()
		_ = cmd.Process.Kill()
		return nil, fmt.Errorf("wait for scrcpy-server: %w", err)
	}
	// The listener only exists for the handshake; keeping it open would hold the
	// port for the life of the session.
	_ = ln.Close()

	src := &Source{
		cfg:     cfg,
		cmd:     cmd,
		conn:    conn,
		cleanup: cleanupReverse,
		exited:  make(chan struct{}),
	}
	go func() {
		src.exitErr = cmd.Wait()
		close(src.exited)
		cleanupReverse()
		log.Printf("capture: scrcpy-server exited device=%s: %v", cfg.Serial, src.exitErr)
	}()

	if err := src.readPreamble(); err != nil {
		src.Stop()
		return nil, err
	}
	return src, nil
}

// Size reports the negotiated capture resolution.
func (s *Source) Size() (int, int) { return s.width, s.height }

// Codec reports the negotiated codec name ("h264" in practice).
func (s *Source) Codec() string { return s.codec }

// DeviceID is the phone's reported name from the stream preamble.
func (s *Source) DeviceID() string { return s.deviceID }

// Exited is closed when the encoder process is gone.
func (s *Source) Exited() <-chan struct{} { return s.exited }

// Stop tears the encoder down. Safe to call more than once.
func (s *Source) Stop() {
	if s.conn != nil {
		_ = s.conn.Close()
		s.conn = nil
	}
	if s.cmd != nil && s.cmd.Process != nil {
		_ = s.cmd.Process.Kill()
	}
}

// readPreamble consumes the stream header.
//
// In order: a fixed 64-byte device name, the 4-byte codec name, then 12 bytes of
// session metadata (flags, width, height). Frame headers only start after these
// 80 bytes; getting them wrong shifts every subsequent read.
func (s *Source) readPreamble() (err error) {
	// The connection has no deadline yet; bound the handshake so a silent phone
	// cannot hang the whole viewer.
	if conn, ok := s.conn.(net.Conn); ok {
		_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
		defer func() { _ = conn.SetReadDeadline(time.Time{}) }()
	}
	br := bufio.NewReaderSize(s.conn, 1<<16)
	preamble := make([]byte, 64+4+12)
	if _, err := io.ReadFull(br, preamble); err != nil {
		return fmt.Errorf("read preamble: %w", err)
	}
	s.deviceID = strings.TrimRight(string(preamble[:64]), "\x00")
	s.codec = strings.TrimRight(string(preamble[64:68]), "\x00")
	s.width = int(binary.BigEndian.Uint32(preamble[72:76]))
	s.height = int(binary.BigEndian.Uint32(preamble[76:80]))
	log.Printf("capture: device=%q codec=%q size=%dx%d", s.deviceID, s.codec, s.width, s.height)

	// Hand the buffered reader back as the stream so no bytes are lost.
	s.conn = &readerConn{Reader: br, closer: s.conn}
	return nil
}

// readerConn keeps the original closer while reading through the buffer.
type readerConn struct {
	io.Reader
	closer io.Closer
}

func (c *readerConn) Close() error { return c.closer.Close() }

// Frames streams access units until the encoder stops or ctx is cancelled.
//
// With send_frame_meta enabled the server prefixes every packet with a 12-byte
// header: an 8-byte pts+flags field followed by a 4-byte size. The flags carry a
// config bit (SPS/PPS) and a key-frame bit, so frame boundaries and key frames
// come straight from the encoder instead of being guessed from start codes.
func (s *Source) Frames(ctx context.Context, onFrame func(Frame)) error {
	if s.conn == nil {
		return errors.New("capture: source already stopped")
	}
	header := make([]byte, 12)
	var prevPTS uint64
	var frames int

	const (
		flagSession  = uint64(1) << 63
		flagConfig   = uint64(1) << 62
		flagKeyFrame = uint64(1) << 61
	)

	// Cancelling the context must interrupt a blocked read, not wait for the
	// next packet: a phone with a static screen can go quiet for seconds, and a
	// viewer that closed its panel must not keep the encoder alive until then.
	stop := context.AfterFunc(ctx, func() {
		if closer, ok := s.conn.(interface{ SetReadDeadline(time.Time) error }); ok {
			_ = closer.SetReadDeadline(time.Now())
		}
	})
	defer stop()

	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if _, err := io.ReadFull(s.conn, header); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
				return io.EOF
			}
			return err
		}

		ptsAndFlags := binary.BigEndian.Uint64(header[:8])
		size := binary.BigEndian.Uint32(header[8:12])
		if size == 0 || size > 32<<20 {
			return fmt.Errorf("capture: bad packet size %d", size)
		}

		payload := make([]byte, size)
		if _, err := io.ReadFull(s.conn, payload); err != nil {
			if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
				return io.EOF
			}
			return err
		}

		if ptsAndFlags&flagSession != 0 {
			// Session metadata (a new display size after a rotation); no picture.
			s.width = int(binary.BigEndian.Uint32(payload[4:8]))
			s.height = int(binary.BigEndian.Uint32(payload[8:12]))
			continue
		}

		frame := Frame{Data: payload}
		if ptsAndFlags&flagConfig != 0 {
			frame.Config = true
			onFrame(frame)
			continue
		}
		frame.KeyFrame = ptsAndFlags&flagKeyFrame != 0
		frame.Duration = DurationFromPTS(ptsAndFlags, prevPTS)
		prevPTS = ptsAndFlags &^ (flagSession | flagConfig | flagKeyFrame)
		frames++
		if frames <= 3 || frames%300 == 0 {
			log.Printf("capture: frame#%d size=%d key=%v", frames, size, frame.KeyFrame)
		}
		onFrame(frame)
	}
}

// DurationFromPTS converts two consecutive presentation timestamps into a
// sample duration. scrcpy sends microseconds; a bogus or non-monotonic delta
// falls back to 20ms so playback never stalls.
func DurationFromPTS(pts, prev uint64) time.Duration {
	// Parenthesise: Go's shift binds tighter than minus, so 1<<62 - 1 would
	// evaluate as 1<<61 and silently truncate valid timestamps.
	const mask = (uint64(1) << 62) - 1
	const fallback = 20 * time.Millisecond
	cur := pts & mask
	last := prev & mask
	if last == 0 || cur <= last {
		return fallback
	}
	d := time.Duration(cur-last) * time.Microsecond
	if d <= 0 || d > 500*time.Millisecond {
		return fallback
	}
	return d
}

// JoinParameterSets builds a self-contained key frame (SPS+PPS+IDR).
func JoinParameterSets(params, frame []byte) []byte {
	if len(params) == 0 || bytes.HasPrefix(frame, params) {
		return append([]byte(nil), frame...)
	}
	out := make([]byte, 0, len(params)+len(frame))
	out = append(out, params...)
	return append(out, frame...)
}

// pushServer uploads scrcpy-server and makes it executable.
func pushServer(ctx context.Context, serial, serverPath string) error {
	push := adbCmd(ctx, serial, "push", serverPath, DeviceServerPath)
	if out, err := push.CombinedOutput(); err != nil {
		return fmt.Errorf("adb push scrcpy-server: %v: %s", err, strings.TrimSpace(string(out)))
	}
	chmod := adbCmd(ctx, serial, "shell", "chmod", "755", DeviceServerPath)
	if out, err := chmod.CombinedOutput(); err != nil {
		return fmt.Errorf("adb chmod scrcpy-server: %v: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

// scrcpyVersion returns the version scrcpy-server was built with.
//
// scrcpy-server rejects any client whose version string differs, and the image
// ships only the server binary (no scrcpy CLI), so the version is pinned in one
// place and can be overridden for local experiments.
func scrcpyVersion() (string, error) {
	if v := strings.TrimSpace(os.Getenv("SCRCPY_VERSION")); v != "" {
		return v, nil
	}
	return DefaultScrcpyVersion, nil
}

// DefaultScrcpyVersion must match the scrcpy-server binary in the image.
const DefaultScrcpyVersion = "4.1"

// serverArgs assembles the app_process invocation.
func serverArgs(cfg Config, version, scid string) []string {
	return []string{
		"shell",
		"CLASSPATH=" + DeviceServerPath,
		"app_process",
		"/",
		"com.genymobile.scrcpy.Server",
		version,
		"log_level=info",
		fmt.Sprintf("max_size=%d", cfg.MaxSize),
		fmt.Sprintf("max_fps=%d", cfg.MaxFPS),
		fmt.Sprintf("video_bit_rate=%d", cfg.BitrateMbps*1_000_000),
		"audio=false",
		"control=false",
		"send_frame_meta=true",
		"cleanup=true",
		"scid=" + scid,
	}
}

// adbCmd builds an adb command pinned to one device.
func adbCmd(ctx context.Context, serial string, args ...string) *exec.Cmd {
	full := make([]string, 0, len(args)+2)
	if serial != "" {
		full = append(full, "-s", serial)
	}
	full = append(full, args...)
	return exec.CommandContext(ctx, "adb", full...)
}

// Shell runs one command on the device and returns its combined output. Used by
// the status probes and by the adb attach/detach hooks.
func Shell(ctx context.Context, serial string, args ...string) (string, error) {
	cmd := adbCmd(ctx, serial, append([]string{"shell"}, args...)...)
	out, err := cmd.CombinedOutput()
	return string(out), err
}
