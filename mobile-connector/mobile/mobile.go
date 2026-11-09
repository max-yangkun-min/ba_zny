// Package mobile exposes the adb tunnel agent to Android via gomobile.
//
// The agent logic is the same one validated in relay-tunnel: dial the relay,
// run smux over the socket, and dial a fresh adbd connection per stream. Only
// the entry point differs - Android needs a start/stop pair instead of a CLI.
package mobile

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"sync"
	"time"

	"github.com/xtaci/smux"
)

// hello mirrors the sandbox side's hub.Hello. Duplicated rather than imported so
// the mobile module can still be built standalone by gomobile.
//
// Serial is the device slot key, not Device: the prototype keyed on Build.MODEL,
// so two phones of the same model replaced each other.
type hello struct {
	Secret         string `json:"secret"`
	Serial         string `json:"serial"`
	Name           string `json:"name,omitempty"`
	Model          string `json:"model,omitempty"`
	AndroidVersion string `json:"android_version,omitempty"`
}

type reply struct {
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
}

const (
	reconnectDelay = 2 * time.Second
	adbdAddr       = "127.0.0.1:5555"
)

var (
	mu        sync.Mutex
	cancel    context.CancelFunc
	running   bool // the reconnect loop is active
	connected bool // the relay socket is currently established
	lastErr   string
	// adbdErr is the last failure to reach the phone's own adbd. Kept apart from
	// lastErr because the two mean opposite things: lastErr means this app cannot
	// reach the server, adbdErr means the server is fine but the phone's adb port
	// is closed, and only the second one needs the user to open wireless
	// debugging.
	adbdErr string
	// deviceSerial 是 ro.serialno，由 Kotlin 层经 SetDeviceInfo 注入，供 devices 命令回显。
	deviceSerial string
	logs    []string
)

// Stringer lets Kotlin read the state line without a custom type.
type Stringer interface {
	String() string
}

// SetDeviceInfo 由 Kotlin 层在启动隧道前调用，注入 ro.serialno 与显示名。
// 手机侧命令分发器的 devices 命令用这里的 serial。
func SetDeviceInfo(serial, name string) {
	mu.Lock()
	deviceSerial = serial
	mu.Unlock()
}

// Start dials the relay and keeps the tunnel alive until Stop is called.
//
// adbdPort is the local port adbd listens on. It is a parameter because
// Android 11+ wireless debugging uses a random port; 5555 is only correct when
// someone has run `adb tcpip 5555` once.
// serial/name/model/androidVersion identify the phone. serial is the slot key,
// the rest is display metadata shown to the user.
func Start(
	relayAddr string,
	secret string,
	serial string,
	name string,
	model string,
	androidVersion string,
) error {
	mu.Lock()
	if running {
		mu.Unlock()
		return fmt.Errorf("already running")
	}
	ctx, c := context.WithCancel(context.Background())
	cancel = c
	running = true
	logs = nil
	mu.Unlock()

	go func() {
		defer func() {
			mu.Lock()
			running = false
			mu.Unlock()
			appendLog("tunnel stopped")
		}()
		runLoop(ctx, relayAddr, hello{
			Secret:         secret,
			Serial:         serial,
			Name:           name,
			Model:          model,
			AndroidVersion: androidVersion,
		})
	}()
	return nil
}

// Stop shuts the tunnel down. It is safe to call when not running.
func Stop() {
	mu.Lock()
	c := cancel
	cancel = nil
	running = false
	connected = false
	mu.Unlock()
	if c != nil {
		c()
	}
}

// Running reports whether the tunnel loop is active. It stays true while the
// loop keeps retrying, so it says nothing about reachability.
func Running() bool {
	mu.Lock()
	defer mu.Unlock()
	return running
}

// Connected reports whether the relay socket is up right now.
//
// The UI needs this instead of Running: the loop reconnects forever, so a
// running tunnel with an unreachable relay would otherwise look healthy.
func Connected() bool {
	mu.Lock()
	defer mu.Unlock()
	return connected
}

// AdbdError returns the last failure to reach the phone's own adbd, empty if the
// port has been answering.
//
// Separate from LastError so the UI can tell "cannot reach the server" from
// "server reached, but adb is not listening on this phone". The second case has
// exactly one fix -- enabling wireless debugging -- and no amount of retrying will
// change it.
func AdbdError() string {
	mu.Lock()
	defer mu.Unlock()
	return adbdErr
}

// ProbeAdbd reports whether the phone's adbd is accepting connections on port.
//
// Called before dialling the server: a closed adbd is the single most common
// setup mistake, and discovering it here produces a clear message instead of a
// tunnel that connects and then fails every adb command.
func ProbeAdbd(port int) bool {
	if port <= 0 {
		return false
	}
	addr := fmt.Sprintf("127.0.0.1:%d", port)
	d := net.Dialer{Timeout: 2 * time.Second}
	c, err := d.Dial("tcp", addr)
	if err != nil {
		return false
	}
	_ = c.Close()
	return true
}

// LastError returns the most recent dial failure, empty if none.
func LastError() string {
	mu.Lock()
	defer mu.Unlock()
	return lastErr
}

func setConnected(v bool) {
	mu.Lock()
	connected = v
	if v {
		lastErr = ""
	}
	mu.Unlock()
}

func setAdbdErr(s string) {
	mu.Lock()
	adbdErr = s
	mu.Unlock()
}

func setLastErr(s string) {
	mu.Lock()
	lastErr = s
	mu.Unlock()
}

// Logs returns the recent log lines, newest last.
func Logs() string {
	mu.Lock()
	defer mu.Unlock()
	out := ""
	for _, l := range logs {
		out += l + "\n"
	}
	return out
}

func appendLog(s string) {
	line := time.Now().Format("15:04:05") + " " + s
	log.Println(line)
	mu.Lock()
	logs = append(logs, line)
	if len(logs) > 200 {
		logs = logs[len(logs)-200:]
	}
	mu.Unlock()
}

// runLoop reconnects forever, mirroring relay-tunnel/agent.go.
func runLoop(ctx context.Context, hubURL string, h hello) {
	for {
		if ctx.Err() != nil {
			return
		}
		if err := dialOnce(ctx, hubURL, h); err != nil {
			setConnected(false)
			setLastErr(err.Error())
			appendLog("dial failed: " + err.Error())
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(reconnectDelay):
		}
	}
}

func dialOnce(ctx context.Context, hubURL string, h hello) error {
	// The tunnel entry is the backend's public WebSocket, not a raw relay port:
	// one entry terminated by nginx, nothing new to publish.
	conn, err := dialWebSocket(ctx, hubURL, h.Secret)
	if err != nil {
		return err
	}
	defer conn.Close()

	stream := newMessageStream(conn)
	if err := sendHello(stream, h); err != nil {
		return err
	}
	if err := readReply(stream); err != nil {
		return err
	}
	setConnected(true)
	setAdbdErr("")
	appendLog("tunnel up to " + hubURL)
	defer setConnected(false)

	cfg := smux.DefaultConfig()
	cfg.KeepAliveInterval = 15 * time.Second
	cfg.KeepAliveTimeout = 25 * time.Second
	sess, err := smux.Client(stream, cfg)
	if err != nil {
		return fmt.Errorf("smux client: %w", err)
	}
	defer sess.Close()

	var loopback net.Dialer
	_ = loopback // adbd 透传已废弃，loopback 仅保留占位
	for {
		stream, err := sess.AcceptStream()
		if err != nil {
			return fmt.Errorf("accept stream: %w", err)
		}
		isCommand, rest, perr := peekCommandType(stream)
		if perr != nil {
			_ = stream.Close()
			continue
		}
		if isCommand {
			go func(reader io.Reader) {
				defer stream.Close()
				dispatchCommand(reader, stream)
			}(rest)
			continue
		}
		// adbd 透传已废弃：非命令流直接关闭，不再桥接 adbd。
		_ = stream.Close()
	}
}

// serveStream bridges one relay stream to a fresh adbd connection.
//
// A new dial per stream is required: adb treats each TCP connection to adbd as
// a separate transport, and sharing one would merge unrelated adb sessions.
// [prefix] is any byte already read off the stream during command-vs-adbd
// discrimination (nil for a fresh stream); it is replayed before the stream bytes.
func serveStream(ctx context.Context, stream *smux.Stream, prefix io.Reader, target string, d net.Dialer) {
	defer stream.Close()

	var src io.Reader = stream
	if prefix != nil {
		src = io.MultiReader(prefix, stream)
	}

	local, err := d.DialContext(ctx, "tcp", target)
	if err != nil {
		// Recorded, not just logged: the tunnel is up at this point, so the UI
		// would otherwise show "connected" while every adb command fails.
		setAdbdErr(fmt.Sprintf("无法连接本机 adbd %s: %v", target, err))
		appendLog(fmt.Sprintf("dial adbd %s: %v", target, err))
		return
	}
	setAdbdErr("")
	defer local.Close()

	done := make(chan struct{}, 2)
	go func() { _, _ = io.Copy(local, src); done <- struct{}{} }()
	go func() { _, _ = io.Copy(stream, local); done <- struct{}{} }()
	<-done
}

// sendHello writes the handshake line through the message stream.
func sendHello(stream *messageStream, h hello) error {
	b, err := json.Marshal(h)
	if err != nil {
		return err
	}
	if _, err := stream.Write(append(b, '\n')); err != nil {
		return fmt.Errorf("write hello: %w", err)
	}
	return nil
}

// readReply reads the tunnel service's verdict. It arrives before any smux bytes,
// so it can be consumed as a plain line.
func readReply(stream *messageStream) error {
	line, err := stream.readLine()
	if err != nil {
		return fmt.Errorf("read reply: %w", err)
	}
	var rep reply
	if err := json.Unmarshal(line, &rep); err != nil {
		return fmt.Errorf("parse reply %q: %w", line, err)
	}
	if !rep.OK {
		return fmt.Errorf("relay rejected: %s", rep.Error)
	}
	return nil
}
