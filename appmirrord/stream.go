// stream.go：GET /stream — 把 websockify 的 WS 端口反向代理给调用方（后端代理/
// 前端查看器）。这是公开路由（不在 /internal/* 下）：它是纯只读像素流转发，不
// 触发任何 launch/spawn 行为，不违反 WP1 design.md 第 3-4 节"launch 语义只走
// computer CLI"的边界，只是把只读观看单独放行，边界见 design-wp2-wp3.md 第 2.2 节。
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
	if !targetRunning() {
		http.Error(w, "没有正在运行的目标，先调用 computer launch", http.StatusConflict)
		return
	}
	if err := ensureWebsockify(); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}

	clientConn, err := streamUpgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Printf("/stream 升级 WS 失败: %v", err)
		return
	}
	defer clientConn.Close()

	upstreamURL := fmt.Sprintf("ws://127.0.0.1:%s/", websockifyPort)
	upstreamConn, _, err := websocket.DefaultDialer.Dial(upstreamURL, nil)
	if err != nil {
		log.Printf("/stream 连接本地 websockify 失败: %v", err)
		_ = clientConn.WriteMessage(websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.CloseInternalServerErr, "upstream unavailable"))
		return
	}
	defer upstreamConn.Close()

	go pumpWS(upstreamConn, clientConn) // 画面：websockify -> 调用方
	pumpWS(clientConn, upstreamConn)    // 输入：调用方 -> websockify（阻塞到任一方断开）
}

// pumpWS 把 src 收到的每一帧原样转发给 dst，直到出错（对端断开/网络错误）为止。
// 不解析 RFB 协议内容，纯字节管道；handleStream 里两个方向各起一路，任一路出错
// 时该函数返回，调用方的 defer 会关掉两个连接，连带让另一路的读/写失败退出。
func pumpWS(src, dst *websocket.Conn) {
	for {
		mt, data, err := src.ReadMessage()
		if err != nil {
			return
		}
		if err := dst.WriteMessage(mt, data); err != nil {
			return
		}
	}
}
