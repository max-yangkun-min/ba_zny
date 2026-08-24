// stream.go：GET /stream — 把 websockify 的 WS 端口反向代理给调用方（后端代理/
// 前端查看器）。这是公开路由（不在 /internal/* 下）：它是纯只读像素流转发，不
// 触发任何 launch/spawn 行为。按 ?session= 区分要连哪个 session 的 websockify
// 实例——appmirrord 内部现在可能同时有多份虚拟屏幕在跑（见 actor.go）。
package main

import (
	"fmt"
	"log"
	"net/http"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

// hostHeartbeatFile 是宿主侧持久沙盒回收器（_docker_reaper.py 的
// reap_orphans）判定容器是否空闲的心跳文件——宿主侧正常靠命令执行路径
// （docker_exec.py 的 _persist_heartbeat）刷新它，appmirrord 的 /stream
// 走的是纯 WS 字节转发，完全不经过那条命令执行路径，人在「电脑镜像」
// 面板里看画面、操作应用的这段时间宿主侧对此一无所知：appmirrord 自己的
// idleReaper 靠 touchBusyAsync 保护得住会话内部状态，但持久容器本身会在
// 默认 30 分钟无命令执行后被 _reap_containers 直接 stop 掉，正在被镜像的
// GUI 应用未保存状态一起被摧毁（Codex review 指出）。appmirrord 进程本身
// 就跑在容器里，直接原生文件写入这个路径即可，不需要经过宿主侧任何 RPC；
// 格式跟 docker_exec.py `_persist_heartbeat_now` 写入时一致（epoch 秒的
// 十进制字符串），宿主侧读取只是 `cat` 完 `float()` 解析，不关心是谁写的。
// 定义成 var（而不是 const）只是为了单测能把路径重定向到临时目录、把间隔
// 调小，不必真的写系统 /tmp 或等 60s——跟 interact.go 的 launchInFlightMaxWait
// 是同一个约定，生产环境永远用这里的默认值，不暴露成环境变量。
var (
	hostHeartbeatFile = "/tmp/.blade_last_active"
	// hostHeartbeatInterval 节流写入频率——WS 画面帧天然高频（远超每秒
	// 一次），每帧都写文件没有必要也浪费 I/O。跟宿主侧 docker_exec.py 的
	// _HEARTBEAT_DEBOUNCE_SECS（60s）保持一个量级，远小于 30 分钟的默认
	// 回收超时，留足安全余量。
	hostHeartbeatInterval = 60 * time.Second
)

// lastHostHeartbeatWriteNano 是最近一次成功写入的 UnixNano 时间戳，多个
// /stream 连接（同一 session 内两个方向的 pumpWS、或者不同 session 各自的
// /stream）会并发调用 touchHostHeartbeat，用 CAS 保证节流窗口内只有一个
// goroutine 真正去写文件，其余直接跳过——不需要额外的锁。
var lastHostHeartbeatWriteNano atomic.Int64

// touchHostHeartbeat 见 hostHeartbeatFile 头注释。写入失败（比如 /tmp 只读
// 这种反常情况）只记日志，不影响画面转发本身——心跳只是"尽量让宿主侧知道
// 有人在用"，不是这条链路的关键路径。
func touchHostHeartbeat() {
	now := time.Now()
	last := lastHostHeartbeatWriteNano.Load()
	if now.UnixNano()-last < hostHeartbeatInterval.Nanoseconds() {
		return
	}
	if !lastHostHeartbeatWriteNano.CompareAndSwap(last, now.UnixNano()) {
		return // 另一个 goroutine 抢先刷新了这一轮，不重复写
	}
	content := strconv.FormatFloat(float64(now.UnixNano())/1e9, 'f', 6, 64)
	if err := os.WriteFile(hostHeartbeatFile, []byte(content), 0o644); err != nil {
		log.Printf("刷新宿主心跳文件失败: %v", err)
	}
}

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
	//
	// closeBoth 顺带关掉 streamDone，让下面的心跳 ticker goroutine 退出——
	// 两路 pumpWS 各自的 goroutine 都会调用 closeBoth，用 sync.Once 保证
	// streamDone 只被关一次（channel 重复 close 会 panic）。
	var closeOnce sync.Once
	streamDone := make(chan struct{})
	closeBoth := func() {
		_ = clientConn.Close()
		_ = upstreamConn.Close()
		closeOnce.Do(func() { close(streamDone) })
	}
	// 真实存在的坑（Codex review 指出，比只在帧流量里刷新心跳更进一步）：
	// pumpWS 里的心跳 touch 只在真的转发一帧的时候触发——如果画面是静态的
	// （没有新帧）、用户也没有点鼠标敲键盘，两路 ReadMessage() 都会一直
	// 阻塞，touchHostHeartbeat 从头到尾一次都不会被调用。用户可能正盯着
	// 一个静止画面看（比如等一个长任务跑完），这段时间只要超过持久沙盒的
	// 默认回收超时（30 分钟），容器就会被直接 stop 掉，正在被镜像的 GUI
	// 应用未保存状态一起丢失。心跳需要跟"这条 /stream 连接是否还活着"绑定，
	// 不能只跟着帧流量走——起一个独立的 ticker，只要连接没断就按
	// hostHeartbeatInterval 周期性刷新，不管这段时间里有没有真实帧/输入
	// 流过。hostHeartbeatInterval<=0 时跳过（time.NewTicker 对非正数会
	// panic；这个值只在测试里为了关掉节流才会被设成 0，见
	// touchHostHeartbeat 头注释，生产路径永远是正数默认值）。
	// handleStream 返回之前要等这里起的所有后台 goroutine 真正退出，不能
	// 只是发出关闭信号就不管了——单测里 hostHeartbeatInterval 是可以被
	// 改写的包级变量，如果心跳 ticker goroutine 活过了这次请求处理（哪怕
	// 只是还没来得及退出的一瞬间），跟下一个用例改写同一个变量就会撞上真实
	// 的数据竞争（-race 能抓到，且不是测试代码的问题——是这个函数没有兑现
	// "我负责的后台工作在我返回之前全部收尾"这个承诺）。两路 pumpWS 只有
	// 调用方那一路（下面直接调用的这个）是同步等待的，另一路（画面方向）
	// 原来是纯 fire-and-forget，一并纳入这个 WaitGroup。
	var background sync.WaitGroup
	if hostHeartbeatInterval > 0 {
		background.Add(1)
		go func() {
			defer background.Done()
			ticker := time.NewTicker(hostHeartbeatInterval)
			defer ticker.Stop()
			for {
				select {
				case <-ticker.C:
					touchHostHeartbeat()
				case <-streamDone:
					return
				}
			}
		}()
	}
	background.Add(1)
	go func() {
		defer background.Done()
		pumpWS(upstreamConn, clientConn, sessionID) // 画面：websockify -> 调用方
		closeBoth()
	}()
	pumpWS(clientConn, upstreamConn, sessionID) // 输入：调用方 -> websockify（阻塞到任一方断开）
	closeBoth()
	background.Wait()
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
		touchHostHeartbeat()
		if err := dst.WriteMessage(mt, data); err != nil {
			return
		}
	}
}
