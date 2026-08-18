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

// TestHandleStreamClosesClientWhenUpstreamClosesFirst 真实复现过的 bug：
// upstream（websockify）先断开时（目标被空闲回收、websockify 自身异常退出），
// upstream->client 这路 pumpWS 先返回，但 client->upstream 那路仍然阻塞在
// clientConn.ReadMessage() 上等浏览器发消息——浏览器什么都不知道，永远不会发，
// handleStream 因此永久卡住，前端看到的是一条冻结但"看起来还连着"的死连接，
// 收不到断开事件。修复后任一路先返回都要主动关掉两个连接，client 这边的读
// 应该在很短时间内就收到断开，而不是无限期挂起。
func TestHandleStreamClosesClientWhenUpstreamClosesFirst(t *testing.T) {
	root := setupStubEnv(t)
	setupWebsockifyStub(t, root)

	port := freeTCPPort(t)
	websockifyPort = port

	// 上游一连上就立刻主动断开，模拟 websockify 先退出——不等 client 发任何消息。
	echoUpgrader := websocket.Upgrader{}
	upstreamMux := http.NewServeMux()
	upstreamMux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		conn, err := echoUpgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		conn.Close()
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

	done := make(chan error, 1)
	go func() {
		_, _, err := clientConn.ReadMessage()
		done <- err
	}()

	select {
	case err := <-done:
		if err == nil {
			t.Fatal("upstream 先断开后，client 侧的读应该收到错误/断开，而不是正常消息")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("超时：upstream 已经断开，但 client 侧的读仍然被无限期挂起，说明两路没有联动关闭")
	}
}

// TestHandleStreamTouchesBusyOnFrameTraffic 真实复现过的问题：idleReaper 只认
// launch/status 调用，人在「电脑镜像」面板里围观/操作产生的是持续的 WS 帧
// 流量，不经过这两个接口。不 touch 的话，一段没人调用 computer CLI 但确实
// 有人在盯着画面操作的时间超过 idleTimeout，会被当成空闲直接回收掉目标，
// 用户操作到一半画面突然消失。验证 /stream 转发帧确实会刷新 lastBusy。
func TestHandleStreamTouchesBusyOnFrameTraffic(t *testing.T) {
	root := setupStubEnv(t)
	setupWebsockifyStub(t, root)

	port := freeTCPPort(t)
	websockifyPort = port

	echoUpgrader := websocket.Upgrader{}
	upstreamMux := http.NewServeMux()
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
			_ = conn.WriteMessage(mt, data)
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

	// 故意把 lastBusy 拨回很久以前，模拟"距上次 launch/status 调用已经很久"
	// 这个真实会发生的状态——此时唯一的活跃信号就是这条 /stream 连接本身。
	lastBusy.Store(time.Now().Add(-time.Hour).UnixMilli())

	if err := clientConn.WriteMessage(websocket.TextMessage, []byte("ping")); err != nil {
		t.Fatalf("写消息失败: %v", err)
	}
	if _, _, err := clientConn.ReadMessage(); err != nil {
		t.Fatalf("读回程消息失败: %v", err)
	}

	if age := time.Now().UnixMilli() - lastBusy.Load(); age > 5000 {
		t.Fatalf("转发过帧之后 lastBusy 应该被刷新到最近，实际距今 %dms", age)
	}
}
