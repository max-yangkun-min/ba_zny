package websocketbin

import (
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/blade-hq/blade-agent/mobiled/internal/hub"
	"github.com/xtaci/smux"
)

// 这个用例复现真实故障：verdict 帧和 smux 帧共用一条 WS 通道时，客户端如果先
// 读了 verdict 再建 smux，剩下的字节必须正好是干净的 smux 流。
func TestVerdictThenSmuxOnSameChannel(t *testing.T) {
	h := hub.New(hub.Config{
		Secret: "tok", PortBase: 17711, PortSpan: 2,
		ProbeInterval: time.Hour,
		// No adb attach in tests: the probe is what the real path adds.
		OnUp: func(hub.Device) {},
	})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := Upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		go Serve(conn, h)
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/tunnel"
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	hello := `{"secret":"tok","serial":"SN-V"}` + "\n"
	if err := conn.WriteMessage(websocket.BinaryMessage, hub.EncodeFrame(hub.FrameData, []byte(hello))); err != nil {
		t.Fatal(err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	_, reply, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("read verdict: %v", err)
	}
	kind, payload := hub.DecodeFrame(reply)
	if kind != hub.FrameData || !strings.Contains(string(payload), `"ok":true`) {
		t.Fatalf("unexpected verdict %d %q", kind, payload)
	}
	t.Logf("verdict ok, size=%d", len(payload))

	// 现在用同一个 conn 建 smux client。verdict 已经被消费，
	// 后续帧必须全部是 smux 帧。
	stream := &wsStream{conn: conn}
	sess, err := smux.Client(stream, nil)
	if err != nil {
		t.Fatalf("smux client: %v", err)
	}
	defer sess.Close()

	// Opening a stream forces a SYN round trip; a protocol mismatch shows up here.
	done := make(chan error, 1)
	go func() {
		st, err := sess.OpenStream()
		if err == nil {
			st.Close()
		}
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("open stream over the tunnel: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("open stream hung")
	}
}

type wsStream struct{ conn *websocket.Conn }

func (s *wsStream) Read(p []byte) (int, error) {
	_, msg, err := s.conn.ReadMessage()
	if err != nil {
		return 0, err
	}
	kind, payload := hub.DecodeFrame(msg)
	if kind == hub.FrameKeepAlive {
		return s.Read(p)
	}
	n := copy(p, payload)
	return n, nil
}

func (s *wsStream) Write(p []byte) (int, error) {
	return len(p), s.conn.WriteMessage(websocket.BinaryMessage, hub.EncodeFrame(hub.FrameData, p))
}
func (s *wsStream) Close() error         { return nil }
func (s *wsStream) LocalAddr() net.Addr  { return nopAddr{} }
func (s *wsStream) RemoteAddr() net.Addr { return nopAddr{} }

type nopAddr struct{}

func (nopAddr) Network() string                      { return "ws" }
func (nopAddr) String() string                       { return "ws" }
func (s *wsStream) SetDeadline(time.Time) error      { return nil }
func (s *wsStream) SetReadDeadline(time.Time) error  { return nil }
func (s *wsStream) SetWriteDeadline(time.Time) error { return nil }
