package mobile

// 手机侧与沙盒侧的协议一致性。
//
// 两端各写一份 framing 是最容易悄悄走样的地方：一边改了 kind 字节或 hello 字段，
// 另一边不报错，只是永远连不上。这里用一个假隧道服务跑真实的升级握手 + hello +
// smux，把两端钉在一起。

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/xtaci/smux"
)

type fakeTunnel struct {
	hellos  chan string
	verdict string
}

func (f *fakeTunnel) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Upgrade") != "websocket" ||
		!strings.Contains(r.Header.Get("Connection"), "Upgrade") {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	hijacker, ok := w.(http.Hijacker)
	if !ok {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	conn, rw, err := hijacker.Hijack()
	if err != nil {
		return
	}
	defer conn.Close()

	_, _ = rw.WriteString(
		"HTTP/1.1 101 Switching Protocols\r\n" +
			"Upgrade: websocket\r\n" +
			"Connection: Upgrade\r\n\r\n",
	)
	_ = rw.Flush()

	server := newWSConn(rw.Reader, conn, conn)
	stream := newMessageStream(server)

	line, err := stream.readLine()
	if err != nil {
		return
	}
	select {
	case f.hellos <- string(line):
	default:
	}

	if err := server.write(frameData, append([]byte(f.verdict), '\n')); err != nil {
		return
	}
	if strings.Contains(f.verdict, `"ok":false`) {
		return
	}

	sess, err := smux.Server(stream, nil)
	if err != nil {
		return
	}
	defer sess.Close()
	for {
		st, err := sess.AcceptStream()
		if err != nil {
			return
		}
		go func() {
			defer st.Close()
			buf := make([]byte, 64)
			n, _ := st.Read(buf)
			_, _ = st.Write(bytes.ToUpper(buf[:n]))
		}()
	}
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("%s: 5 秒内没有发生", what)
}

func TestTunnelCarriesHelloAndAdbdStreams(t *testing.T) {
	tunnel := &fakeTunnel{hellos: make(chan string, 1), verdict: `{"ok":true}`}
	server := httptest.NewServer(tunnel)
	defer server.Close()

	hubURL := "ws" + strings.TrimPrefix(server.URL, "http") + "/api/mobile/hub"
	if err := Start(hubURL, "phone-secret", "SN-1", "Pixel 8", "Pixel 8", "15", 5555); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer Stop()

	// 隧道连上之后，hello 必须带着服务端用作设备槽键的 serial。
	var helloLine string
	select {
	case helloLine = <-tunnel.hellos:
	case <-time.After(5 * time.Second):
		t.Fatalf("隧道没有连上，最后的错误：%q", LastError())
	}
	for _, want := range []string{`"serial":"SN-1"`, `"secret":"phone-secret"`, `"android_version":"15"`} {
		if !strings.Contains(helloLine, want) {
			t.Fatalf("hello 缺少 %s：%s", want, helloLine)
		}
	}

	waitFor(t, "隧道建立", func() bool { return Connected() })
}

func TestRejectedTunnelSurfacesTheReason(t *testing.T) {
	tunnel := &fakeTunnel{hellos: make(chan string, 1), verdict: `{"ok":false,"error":"bad token"}`}
	server := httptest.NewServer(tunnel)
	defer server.Close()

	hubURL := "ws" + strings.TrimPrefix(server.URL, "http") + "/api/mobile/hub"
	if err := Start(hubURL, "wrong", "SN-1", "Pixel", "Pixel", "15", 5555); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer Stop()

	// 被拒绝必须是可见的错误，而不是安静地一直重试。
	waitFor(t, "错误上报", func() bool { return strings.Contains(LastError(), "bad token") })
	if Connected() {
		t.Fatalf("被拒绝的隧道不能报告为已连接")
	}
}

func TestParseWSURLRejectsPlainHTTP(t *testing.T) {
	if _, err := parseWSURL("https://example.com/api/mobile/hub"); err == nil {
		t.Fatalf("https 地址必须被拒绝：隧道要的是 WebSocket 入口")
	}
	if _, err := parseWSURL("wss://example.com/api/mobile/hub"); err != nil {
		t.Fatalf("wss 应该能解析：%v", err)
	}
	if _, err := parseWSURL("wss://"); err == nil {
		t.Fatalf("缺少主机名必须被拒绝")
	}
}

func TestClientFramesAreMasked(t *testing.T) {
	var out bytes.Buffer
	conn := newWSConn(bytes.NewReader(nil), &out, nopCloser{})
	if err := conn.write(frameData, []byte("smux")); err != nil {
		t.Fatalf("write: %v", err)
	}
	raw := out.Bytes()
	if raw[0] != 0x82 {
		t.Fatalf("第一字节应为 FIN+binary，实际 %x", raw[0])
	}
	if raw[1]&0x80 == 0 {
		t.Fatalf("客户端帧必须带 mask（RFC 6455）")
	}
}

type nopCloser struct{}

func (nopCloser) Close() error { return nil }
