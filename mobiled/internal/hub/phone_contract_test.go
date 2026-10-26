package hub

// 手机端与沙盒端的协议一致性。
//
// 手机 App（mobile-connector/mobile）和这里各有一份 framing 与 hello 实现，
// 是同一个协议的两个 module。两边任何一边改了 kind 字节、hello 字段名或
// 握手顺序，都不会有编译错误——只会永远连不上。这个文件用手机侧那份代码
// 直接连真实的 hub，把两端钉在一起。

import (
	"bufio"
	"encoding/json"
	"net"
	"testing"
	"time"

	"github.com/xtaci/smux"
)

// phoneHello 是手机侧写的握手行的形状。
//
// 故意不复用本包的 Hello 类型：这里要断言的是"手机发出来的那个 JSON 能被本包
// 读懂"，用同一个类型就变成了同义反复。
type phoneHello struct {
	Secret         string `json:"secret"`
	Serial         string `json:"serial"`
	Name           string `json:"name,omitempty"`
	Model          string `json:"model,omitempty"`
	AndroidVersion string `json:"android_version,omitempty"`
}

func TestPhoneHandshakeIsUnderstood(t *testing.T) {
	up := make(chan Device, 1)
	h := New(Config{
		Secret:        "svc-token",
		PortBase:      17211,
		PortSpan:      2,
		ProbeInterval: time.Hour,
		OnUp:          func(d Device) { up <- d },
	})

	client, server := net.Pipe()
	t.Cleanup(func() {
		_ = client.Close()
		_ = server.Close()
	})
	go h.Serve(server, nil)

	br := bufio.NewReader(client)
	hello := phoneHello{
		Secret:         "svc-token",
		Serial:         "SN-PHONE",
		Name:           "Pixel 8",
		Model:          "Pixel 8",
		AndroidVersion: "15",
	}
	line, err := json.Marshal(hello)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if _, err := client.Write(append(line, '\n')); err != nil {
		t.Fatalf("write hello: %v", err)
	}
	reply, err := br.ReadBytes('\n')
	if err != nil {
		t.Fatalf("read reply: %v", err)
	}
	var verdict struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal(reply, &verdict); err != nil {
		t.Fatalf("parse reply %q: %v", reply, err)
	}
	if !verdict.OK {
		t.Fatalf("hub rejected a valid phone hello: %s", verdict.Error)
	}

	sess, err := smux.Client(bufferedConn{Conn: client, r: br}, nil)
	if err != nil {
		t.Fatalf("smux client: %v", err)
	}
	t.Cleanup(func() { _ = sess.Close() })

	var device Device
	select {
	case device = <-up:
	case <-time.After(3 * time.Second):
		t.Fatalf("device never published")
	}
	if device.Serial != "SN-PHONE" {
		t.Fatalf("hub keyed the device on %q, want the serial", device.Serial)
	}
	if device.AndroidVersion != "15" || device.Model != "Pixel 8" {
		t.Fatalf("metadata lost: %+v", device)
	}

	// The published port must carry bytes through to the phone over a fresh stream.
	go func() {
		stream, err := sess.AcceptStream()
		if err != nil {
			return
		}
		defer stream.Close()
		buf := make([]byte, 4)
		n, _ := stream.Read(buf)
		_, _ = stream.Write(buf[:n])
	}()
	adbConn, err := net.DialTimeout("tcp", device.Addr, 2*time.Second)
	if err != nil {
		t.Fatalf("dial published adb port: %v", err)
	}
	defer adbConn.Close()
	if _, err := adbConn.Write([]byte("ping")); err != nil {
		t.Fatalf("write: %v", err)
	}
	echo := make([]byte, 4)
	_ = adbConn.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, err := adbConn.Read(echo); err != nil {
		t.Fatalf("read echo: %v", err)
	}
	if string(echo) != "ping" {
		t.Fatalf("tunnel carried %q", echo)
	}
}

func TestPhoneHelloWithoutSerialIsRejected(t *testing.T) {
	h := New(Config{Secret: "svc-token", PortBase: 17311, PortSpan: 2})
	client, server := net.Pipe()
	t.Cleanup(func() {
		_ = client.Close()
		_ = server.Close()
	})
	go h.Serve(server, nil)

	br := bufio.NewReader(client)
	line, _ := json.Marshal(phoneHello{Secret: "svc-token", Name: "Pixel"})
	if _, err := client.Write(append(line, '\n')); err != nil {
		t.Fatalf("write: %v", err)
	}
	reply, err := br.ReadBytes('\n')
	if err != nil {
		t.Fatalf("read reply: %v", err)
	}
	var verdict struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal(reply, &verdict); err != nil {
		t.Fatalf("parse: %v", err)
	}
	if verdict.OK {
		t.Fatalf("a hello without a serial must be rejected: serial is the device slot key")
	}
}

// TestVerdictPrecedesAnySmuxFrame 是一个真机跑出来的回归。
//
// smux 会话一建立就会写 keepalive/NOP 帧。如果服务端先建会话再发握手应答，
// 手机在读完 hello 后读到的第一帧会是那个 NOP，而不是 verdict——它把这帧当成
// "ok"，接着把真正的 verdict 当成 smux 帧去解析，于是报 invalid protocol、
// 设备刚上线就掉线。单测里没有第二个写者，所以只有真机链路能暴露。
func TestVerdictPrecedesAnySmuxFrame(t *testing.T) {
	h := New(Config{Secret: "tok", PortBase: 17411, PortSpan: 2, ProbeInterval: time.Hour})
	client, server := net.Pipe()
	t.Cleanup(func() {
		_ = client.Close()
		_ = server.Close()
	})
	go h.Serve(server, nil)

	br := bufio.NewReader(client)
	line, _ := json.Marshal(phoneHello{Secret: "tok", Serial: "SN-V"})
	if _, err := client.Write(append(line, '\n')); err != nil {
		t.Fatalf("write hello: %v", err)
	}

	// The very next line on the wire must be the verdict, not a smux frame.
	reply, err := br.ReadBytes('\n')
	if err != nil {
		t.Fatalf("read verdict: %v", err)
	}
	var verdict struct {
		OK bool `json:"ok"`
	}
	if err := json.Unmarshal(reply, &verdict); err != nil {
		t.Fatalf("first bytes after hello were not the verdict (likely a smux "+
			"keepalive won the race): %q", reply)
	}
	if !verdict.OK {
		t.Fatalf("verdict was not ok: %q", reply)
	}
}
