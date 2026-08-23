// stream.go：GET /stream — 把 websockify 的 WS 端口反向代理给调用方（后端代理/
// 前端查看器）。这是公开路由（不在 /internal/* 下）：它是纯只读像素流转发，不
// 触发任何 launch/spawn 行为。按 ?session= 区分要连哪个 session 的 websockify
// 实例——appmirrord 内部现在可能同时有多份虚拟屏幕在跑（见 actor.go）。
package main

import (
	"fmt"
	"log"
	"net/http"

	"github.com/gorilla/websocket"
)

// streamUpgrader 不在这里判断请求来源——跨源/token 校验已经在 main.go 的
// requireAuth 中间件完成（loopback 免鉴权、非 loopback 需 token），这里重复判断
// 只会制造两套不一致的信任边界。
var streamUpgrader = websocket.Upgrader{
	ReadBufferSize:  4096,
	WriteBufferSize: 4096,
	CheckOrigin:     func(r *http.Request) bool { return true },
}

func handleStream(w http.ResponseWriter, r *http.Request) {
	sessionID := r.URL.Query().Get("session")

	reply := make(chan streamInfoReply, 1)
	globalActor.inbox <- streamInfoReq{sessionID: sessionID, reply: reply}
	res := <-reply
	if res.err != nil {
		status := http.StatusConflict
		if res.err.Code == "launch_failed" {
			status = http.StatusInternalServerError
		}
		http.Error(w, res.err.Message, status)
		return
	}

	// handleStreamInfo 成功回复的同时，已经在 actor 里预占了这个 session 的
	// activeStreams（见 sessionState.activeStreams 字段头注释）——从这里
	// 开始，不管接下来走成功建流还是升级/连本地 websockify 失败，都必须
	// 恰好发一次 streamDisconnectedMsg 把这次预占还回去，否则计数只增不减，
	// findEvictionCandidate 会把这个 session 永远当"有人在用"，再也选不上。
	release := func() {
		globalActor.inbox <- streamDisconnectedMsg{sessionID: sessionID, generation: res.generation}
	}

	clientConn, err := streamUpgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Printf("/stream 升级 WS 失败: %v", err)
		release()
		return
	}
	defer clientConn.Close()

	upstreamURL := fmt.Sprintf("ws://127.0.0.1:%s/", res.websockifyPort)
	upstreamConn, _, err := websocket.DefaultDialer.Dial(upstreamURL, nil)
	if err != nil {
		log.Printf("/stream 连接本地 websockify 失败: %v", err)
		_ = clientConn.WriteMessage(websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.CloseInternalServerErr, "upstream unavailable"))
		release()
		return
	}
	defer upstreamConn.Close()
	defer release()

	// 真实复现过的 bug：两路各自阻塞在自己的 Read 上，任一方向出错只会让那一路
	// 的 pumpWS 自己返回，不会影响另一路——它在读另一个连接，压根不知道对方已经
	// 结束。目标被空闲回收（websockify 先退出）或 websockify 自身异常退出时，
	// upstream->client 这路会先返回，但 client->upstream 那路仍然阻塞在
	// clientConn.ReadMessage() 上（等浏览器发消息，浏览器什么都不知道，自然不会
	// 发），handleStream 因此永久卡住，defer 也就永远排不上号——前端看到的是一条
	// "看起来还连着、画面却冻住"的死连接，收不到断开事件，进不了自己的重连/
	// 恢复 UI。任一路先返回，就立刻主动关掉两个连接，把还阻塞着的另一路的 Read
	// 顶出来，让 handleStream 真正走完、defer 生效、前端拿到一次干净的断开。
	closeBoth := func() {
		_ = clientConn.Close()
		_ = upstreamConn.Close()
	}
	go func() {
		pumpWS(upstreamConn, clientConn, sessionID) // 画面：websockify -> 调用方
		closeBoth()
	}()
	pumpWS(clientConn, upstreamConn, sessionID) // 输入：调用方 -> websockify（阻塞到任一方断开）
	closeBoth()
}

// pumpWS 把 src 收到的每一帧原样转发给 dst，直到出错（对端断开/网络错误）为止。
// 不解析 RFB 协议内容，纯字节管道。
//
// 每转发成功一帧就上报一次活跃：真实复现过的问题——idleReaper 只认
// launch/status 调用，人在「电脑镜像」面板里看画面、点鼠标、敲键盘完全不会
// 触发这两个接口，只会产生持续的 WS 帧流量。不 touch 的话，一段没人调用
// computer CLI 但确实有人在盯着画面操作的时间超过 idleTimeout（默认 10
// 分钟），会被当成"空闲"直接回收掉目标和虚拟屏幕——用户正操作到一半，画面
// 突然消失。画面帧本身天然高频，只要连接还开着就有帧流过，touch 频率完全
// 够用，不需要额外的定时器。
func pumpWS(src, dst *websocket.Conn, sessionID string) {
	for {
		mt, data, err := src.ReadMessage()
		if err != nil {
			return
		}
		globalActor.touchBusyAsync(sessionID)
		if err := dst.WriteMessage(mt, data); err != nil {
			return
		}
	}
}
