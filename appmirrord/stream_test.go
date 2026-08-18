package main

import (
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// freeTCPPort 找一个当前空闲的 127.0.0.1 端口，返回字符串形式端口号。
func freeTCPPort(t *testing.T) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("分配空闲端口失败: %v", err)
	}
	port := l.Addr().(*net.TCPAddr).Port
	_ = l.Close()
	return strconv.Itoa(port)
}

// waitForPort 轮询直到 127.0.0.1:port 能连上，超时失败。
func waitForPort(t *testing.T, port string) {
	t.Helper()
	for i := 0; i < 50; i++ {
		conn, err := net.DialTimeout("tcp", "127.0.0.1:"+port, 100*time.Millisecond)
		if err == nil {
			_ = conn.Close()
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("端口 %s 在超时前一直没起来", port)
}

func TestHandleStreamRejectsWhenNoTarget(t *testing.T) {
	setupStubEnv(t)

	srv := httptest.NewServer(http.HandlerFunc(handleStream))
	defer srv.Close()

	resp, err := http.Get(srv.URL)
	if err != nil {
		t.Fatalf("请求失败: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("没有目标在运行时应该返回 409，got %d", resp.StatusCode)
	}
}

func TestHandleStreamProxiesBytesBothWays(t *testing.T) {
	root := setupStubEnv(t)
	setupWebsockifyStub(t, root) // 桩进程只用来让 ensureWebsockify 认为"进程活着"

	// 用一个真实的 in-process WS server 顶替真实 websockify，绑到 websockifyPort，
	// 验证 handleStream 双向转发字节不丢不改。
	port := freeTCPPort(t)
	websockifyPort = port

	echoUpgrader := websocket.Upgrader{}
	upstreamMux := http.NewServeMux()
	received := make(chan string, 4)
	upstreamMux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		conn, err := echoUpgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		for {
			mt, data, err := conn.ReadMessage()
			if err != nil {
				return
			}
			received <- string(data)
			_ = conn.WriteMessage(mt, []byte("upstream-echo:"+string(data)))
		}
	})
	upstream := &http.Server{Addr: "127.0.0.1:" + port, Handler: upstreamMux}
	go upstream.ListenAndServe()
	defer upstream.Close()
	waitForPort(t, port)

	app := filepath.Join(root, "app.sh")
	writeExecutable(t, app, "#!/bin/sh\nsleep 300\n")
	if _, err := launchTarget(app, nil, 800, 600); err != nil {
		t.Fatalf("launchTarget 失败: %v", err)
	}

	streamSrv := httptest.NewServer(http.HandlerFunc(handleStream))
	defer streamSrv.Close()
	wsURL := "ws" + strings.TrimPrefix(streamSrv.URL, "http")

	clientConn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("连接 /stream 失败: %v", err)
	}
	defer clientConn.Close()

	if err := clientConn.WriteMessage(websocket.TextMessage, []byte("client-hello")); err != nil {
		t.Fatalf("写消息失败: %v", err)
	}

	select {
	case got := <-received:
		if got != "client-hello" {
			t.Fatalf("上游收到的消息不对: %q", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("超时：上游没收到 client -> upstream 方向的消息")
	}

	_, data, err := clientConn.ReadMessage()
	if err != nil {
		t.Fatalf("读回程消息失败: %v", err)
	}
	if string(data) != "upstream-echo:client-hello" {
		t.Fatalf("client 收到的回程消息不对: %q", data)
	}
}
