package main

import (
	"net"
	"net/http"
	"net/http/httptest"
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

// setGlobalActorForTest 把 handleStream/handleLaunch/handleStatus 依赖的
// globalActor 换成测试构造的实例，测试结束不需要恢复（每个测试跑在同一个
// 串行执行的包内，下一个用到 globalActor 的测试会自己重新赋值）。
func setGlobalActorForTest(actor *daemonActor) {
	globalActor = actor
}

func TestHandleStreamRejectsWhenNoTarget(t *testing.T) {
	setupStubEnv(t)
	setGlobalActorForTest(newTestActor(t, 4, 99, 16100))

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

// launchWithFakeUpstream 是本文件几条测试共用的搭建逻辑：起一个真实的
// in-process WS server 顶替真实 websockify，把 slotPool 的 wsPortBase 设成
// 这个 server 监听的端口（单 session、slot 0，wsPortFor(0)==wsPortBase），
// 这样 actor 发布的 websockifyPort 会直接指向这个假 upstream；websockify
// 桩程序本身只是个 sleep 300 的装饰进程，用来让 processAlive 判断为真，
// 真正的字节流量走的是这个假 upstream。
func launchWithFakeUpstream(t *testing.T, handler http.HandlerFunc) (root string, actor *daemonActor, upstreamPort string) {
	t.Helper()
	root = setupStubEnv(t)
	setupWebsockifyStub(t, root)

	port := freeTCPPort(t)
	upstream := &http.Server{Addr: "127.0.0.1:" + port, Handler: http.HandlerFunc(handler)}
	go upstream.ListenAndServe()
	t.Cleanup(func() { _ = upstream.Close() })
	waitForPort(t, port)

	portNum, err := strconv.Atoi(port)
	if err != nil {
		t.Fatal(err)
	}
	actor = newTestActor(t, 1, 99, portNum)
	setGlobalActorForTest(actor)

	app := root + "/app.sh"
	writeExecutable(t, app, "#!/bin/sh\nsleep 300\n")
	if _, err := testLaunch(t, actor, "s1", app, nil, 800, 600); err != nil {
		t.Fatalf("launch 失败: %v", err)
	}
	// handleStream 的 defer（含新增的 streamDisconnectedMsg 上报）要等底层
	// 连接真正关闭之后才会跑完——WS 升级会 hijack 掉底层连接，标准库对
	// hijack 过的连接不再保证生命周期跟踪，测试里 streamSrv.Close()/
	// clientConn.Close() 不保证这段 defer 已经跑完。如果不等，下一个测试
	// 调 setGlobalActorForTest 换掉 globalActor 时，这个还没跑完的
	// goroutine 仍然在读旧的 globalActor，会被 -race 抓到（真实撞到过：
	// 单纯加一个新的 globalActor 读点就把这个既有的时序缝隙撞开了）。
	// t.Cleanup 保证在测试函数自己的 defer（关闭连接）都跑完之后才执行，
	// 这里再等 activeStreams 归零，间接确认对应的 defer 链已经走完。
	t.Cleanup(func() { waitForActiveStreamsZero(t, actor, "s1") })
	return root, actor, port
}

// waitForActiveStreamsZero 轮询等 session 的 activeStreams 归零——见
// launchWithFakeUpstream 里的调用点说明。
func waitForActiveStreamsZero(t *testing.T, actor *daemonActor, sessionID string) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		var n int
		runOnActor(t, actor, func(a *daemonActor) {
			if s := a.targets[sessionID]; s != nil {
				n = s.activeStreams
			}
		})
		if n == 0 {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("等待 session %s 的 activeStreams 归零超时", sessionID)
}

func TestHandleStreamProxiesBytesBothWays(t *testing.T) {
	echoUpgrader := websocket.Upgrader{}
	received := make(chan string, 4)
	_, _, _ = launchWithFakeUpstream(t, func(w http.ResponseWriter, r *http.Request) {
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

	streamSrv := httptest.NewServer(http.HandlerFunc(handleStream))
	defer streamSrv.Close()
	wsURL := "ws" + strings.TrimPrefix(streamSrv.URL, "http") + "?session=s1"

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
// upstream（websockify）先断开时，client->upstream 那路不能永久卡住，任一路
// 先返回都要主动关掉两个连接。
func TestHandleStreamClosesClientWhenUpstreamClosesFirst(t *testing.T) {
	echoUpgrader := websocket.Upgrader{}
	_, _, _ = launchWithFakeUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		conn, err := echoUpgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		conn.Close()
	})

	streamSrv := httptest.NewServer(http.HandlerFunc(handleStream))
	defer streamSrv.Close()
	wsURL := "ws" + strings.TrimPrefix(streamSrv.URL, "http") + "?session=s1"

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
// 流量，不经过这两个接口。验证 /stream 转发帧确实会刷新这个 session 的
// lastBusyMs（新模型下按 session 各自维护，不是旧代码的全局 lastBusy）。
func TestHandleStreamTouchesBusyOnFrameTraffic(t *testing.T) {
	echoUpgrader := websocket.Upgrader{}
	_, actor, _ := launchWithFakeUpstream(t, func(w http.ResponseWriter, r *http.Request) {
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

	streamSrv := httptest.NewServer(http.HandlerFunc(handleStream))
	defer streamSrv.Close()
	wsURL := "ws" + strings.TrimPrefix(streamSrv.URL, "http") + "?session=s1"

	clientConn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("连接 /stream 失败: %v", err)
	}
	defer clientConn.Close()

	// 故意把 lastBusyMs 拨回很久以前，模拟"距上次 launch/status 调用已经很久"
	// 这个真实会发生的状态——此时唯一的活跃信号就是这条 /stream 连接本身。
	// 通过 touchBusyReq 消息去改（不直接从测试 goroutine 写 actor 内部字段，
	// 避免跟 actor 自己的 goroutine 产生数据竞争）。
	reply := make(chan statusReply, 1)
	actor.inbox <- statusReq{sessionID: "s1", reply: reply}
	<-reply // 确保上面 launch 产生的状态已经落地，再直接操作内部字段前先同步一次

	setLastBusyFarInThePast(t, actor, "s1")

	if err := clientConn.WriteMessage(websocket.TextMessage, []byte("ping")); err != nil {
		t.Fatalf("写消息失败: %v", err)
	}
	if _, _, err := clientConn.ReadMessage(); err != nil {
		t.Fatalf("读回程消息失败: %v", err)
	}

	// 帧转发之后立刻查一次 status（跟 /stream 的 touchBusyAsync 走的是同一个
	// actor.inbox，天然排在它后面处理，不需要额外 sleep 等待）。
	reply2 := make(chan statusReply, 1)
	actor.inbox <- statusReq{sessionID: "s1", reply: reply2}
	<-reply2

	if age := time.Now().UnixMilli() - readLastBusyMs(t, actor, "s1"); age > 5000 {
		t.Fatalf("转发过帧之后 lastBusyMs 应该被刷新到最近，实际距今 %dms", age)
	}
}

// setLastBusyFarInThePast/readLastBusyMs：白盒读写 actor 内部 sessionState
// 未导出字段，统一走 runOnActor（见 app_test.go）在 actor 自己的 goroutine
// 里执行，不直接从测试 goroutine 触碰 actor.targets——/stream 转发帧的
// goroutine 会通过 touchBusyAsync 并发写这个字段，直接读写会被 -race 抓到。
func setLastBusyFarInThePast(t *testing.T, actor *daemonActor, sessionID string) {
	t.Helper()
	runOnActor(t, actor, func(a *daemonActor) {
		s := a.targets[sessionID]
		if s == nil {
			t.Fatalf("session %s 应该已经存在", sessionID)
		}
		s.lastBusyMs = time.Now().Add(-time.Hour).UnixMilli()
	})
}

func readLastBusyMs(t *testing.T, actor *daemonActor, sessionID string) int64 {
	t.Helper()
	var ms int64
	runOnActor(t, actor, func(a *daemonActor) {
		s := a.targets[sessionID]
		if s == nil {
			t.Fatalf("session %s 应该已经存在", sessionID)
		}
		ms = s.lastBusyMs
	})
	return ms
}
