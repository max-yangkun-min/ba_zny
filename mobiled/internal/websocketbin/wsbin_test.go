package websocketbin

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/blade-hq/blade-agent/mobiled/internal/hub"
)

// 手机侧真实走的入口是 WebSocket，而 hub 的单元测试只覆盖了裸 conn。
// 这个用例把两条连起来：只有 hello 真的到达 hub、设备真的被发布，才算入口成立。
func TestHelloReachesHubOverWebSocket(t *testing.T) {
	up := make(chan hub.Device, 1)
	h := hub.New(hub.Config{
		Secret:        "tok",
		PortBase:      17511,
		PortSpan:      2,
		ProbeInterval: time.Hour,
		OnUp:          func(d hub.Device) { up <- d },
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
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{"X-Mobiled-Token": {"tok"}})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	hello := `{"secret":"tok","serial":"SN-WS","name":"Pixel","model":"Pixel","android_version":"15"}` + "\n"
	if err := conn.WriteMessage(websocket.BinaryMessage, hub.EncodeFrame(hub.FrameData, []byte(hello))); err != nil {
		t.Fatalf("write hello: %v", err)
	}

	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	_, reply, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("read verdict: %v", err)
	}
	kind, payload := hub.DecodeFrame(reply)
	if kind != hub.FrameData {
		t.Fatalf("verdict must be a data frame, got kind=%d", kind)
	}
	if !strings.Contains(string(payload), `"ok":true`) {
		t.Fatalf("unexpected verdict: %q", payload)
	}

	select {
	case device := <-up:
		if device.Serial != "SN-WS" {
			t.Fatalf("hub keyed on %q", device.Serial)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("device never published through the WebSocket entry")
	}
}
