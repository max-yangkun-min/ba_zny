// actor.go：核心状态机。单个 goroutine（daemonActor.run）串行处理全部状态
// 变更，替代旧版"3 组全局变量 + 3 把锁 + guard 传值重新校验"的模型——同一
// 时刻只有一条逻辑在改 targets/pool，不需要锁，也不需要 guard 校验去防
// ABA 问题（旧模型下"判断+动手"之间会被别的 goroutine 抢先改状态；这里
// 判断和动手在同一条消息处理里，中间不会被别的消息插进来）。
//
// 唯一的例外是"这条消息是不是还对应我认的这次尝试"——起 Xvnc/websockify/
// 目标进程这类耗时 I/O 由 worker goroutine 异步做，结果通过消息回传给
// actor，回传路上这个 session 完全可能已经被别的操作（重新 launch、idle
// 回收）取代。generation 计数器就是用来识别这种"迟到消息"的：每次 actor
// 开始一次新的"拉起尝试"就 +1，worker 回传消息里带着它发起时的那个值，
// actor 收到消息时如果发现 generation 对不上，就知道这条消息已经作废，
// 直接清理掉它可能创建出的进程，不碰当前状态。
package main

import (
	"fmt"
	"log"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"
)

type sessionPhase int

const (
	phaseIdle sessionPhase = iota
	// phaseWaitingForSlot：池子满了，正在等一个被自动驱逐的会话腾出槽位
	// （见 findEvictionCandidate/resumeNextWaitingLaunch），这次的
	// launch 参数存在 pendingLaunch 里，槽位腾出来后继续走正常流程。
	phaseWaitingForSlot
	phaseLaunching
	phaseRunning
	phaseStopping
)

type sessionState struct {
	sessionID  string
	generation uint64
	phase      sessionPhase
	slot       int // -1 = 未持有槽位

	displayNum     string
	websockifyPort string
	rfbPort        int

	exec          string
	args          []string
	width, height int

	cmd           *exec.Cmd
	xvncCmd       *exec.Cmd
	websockifyCmd *exec.Cmd
	// websockifyGeneration 是 websockify 这一个子进程自己的世代计数器，跟
	// sessionState.generation（整个 session 的拉起尝试世代）是两回事——
	// websockify 懒启动/自愈重启（handleStreamInfo/handleWebsockifyRestarted）
	// 不会、也不该去动外层 generation（目标/Xvnc 都没变，仍然是同一次拉起
	// 尝试）。每次 handleWebsockifyRestarted 成功换上一个新实例就 +1，
	// websockifyExitedMsg 带着它发起监听时的那个值一起回传——不这样区分的
	// 话，旧实例意外死亡触发自愈重启、新实例已经换上之后，旧实例的退出
	// 消息才姗姗来迟（两个 goroutine 各自往 inbox 发消息，先后顺序不保证），
	// handleWebsockifyExited 光凭外层 generation 相同就会把刚换上的新实例
	// 句柄当"死了"给清掉——下一次 /stream 请求会在这个还活着的端口上再起
	// 一个 websockify，actor 从此彻底失去对这个正常工作实例的追踪（Codex
	// review 指出）。
	websockifyGeneration uint64
	// pendingStreamInfoReplies 是 handleStreamInfo 懒重启 websockify 期间
	// 排队等结果的 reply 列表——两个 /stream 请求在同一个 session 上前后脚
	// 到达、都撞见 websockifyCmd 已死时，第一个触发 startWebsockify（约
	// 300ms），第二个（及之后更多）不重复起 worker、也不直接拒绝，而是把
	// 自己的 reply 也塞进这个列表，等那次 startWebsockify 真正跑完后一起
	// 收到结果。非空表示"当前有一次重启正在路上"，这就是替代旧版单个
	// bool 标记的判据。
	//
	// 为什么不能直接拒绝（早期实现踩过的坑，深度 review 抓出来的）：这个
	// 函数的调用方是浏览器端 noVNC 的重连逻辑（AppMirrorViewer.tsx），它
	// 完全不认识"launch_in_progress/retryable"这套语义，收到失败只会按
	// 自己的指数退避节奏（2s/4s/8s/15s）重新连——本来 300ms 就能等到的
	// 结果，会被拉长成以秒计的等待，而且每次重连都要重新起一个 RFB 实例、
	// 重新画一次画面容器，表现为连接慢、画面反复闪烁。跟 handleLaunch 的
	// "第二个请求直接拒绝"不是一回事：handleLaunch 的调用方是 computer
	// CLI 的 ensureAlive()，它自己就有一套认这个语义的重试循环，两个函数
	// 面对的调用方语义不一样，不需要用同一种应对模式。
	pendingStreamInfoReplies []chan streamInfoReply

	// activeStreams 既是"当前打开着的 /stream 连接数"，也充当"已经把
	// websockify 端口发给某个 /stream 请求、但对方还没真正连上"的预占计数
	// ——handleStreamInfo 在把 reply 发出去的同一条消息处理里就 +1（见那
	// 里的注释），stream.go 的 handleStream 保证从收到这次成功 reply 起，
	// 不管后续走成功建流还是任何一条失败路径，都会发恰好一次
	// streamDisconnectedMsg 把这次预占还回来。findEvictionCandidate 挑
	// "没人正在用"的自动驱逐对象时，只在这个值为 0 的会话里选——不能把
	// 一个 reply 已经发出去、noVNC 正在路上建连接的会话当成"没人用"抢先
	// 驱逐掉（早期实现的真实竞态，Codex review 指出：reply 发出到
	// handleStream 真正建好连接之间有 WS 升级/连本地 websockify 这段
	// I/O，这段窗口期旧代码里 activeStreams 仍是 0）。
	activeStreams int

	// pendingLaunch 只在 phase == phaseWaitingForSlot 时有效，存着这次
	// 排队等槽位的 launch 参数——槽位腾出来后（resumeNextWaitingLaunch）
	// 从这里取出参数继续走 startLaunchWorker，跟 phaseIdle 直接有槽位可用
	// 时是同一段收尾代码。
	pendingLaunch *pendingLaunchIntent

	lastBusyMs int64

	inFlightReply chan launchReply
}

type pendingLaunchIntent struct {
	exec          string
	args          []string
	width, height int
	cwd           string
	reply         chan launchReply
}

// ---- 消息类型 ----

type actorMsg any

// launchReq/statusReq/streamInfoReq：HTTP handler 发给 actor，带 reply
// channel，handler 阻塞等待自己那一条回复（不影响 actor 处理其它消息）。
type launchReq struct {
	sessionID     string
	exec          string
	args          []string
	width, height int
	cwd           string
	reply         chan launchReply
}
type launchReply struct {
	display       string
	width, height int
	err           *apiError
}

type statusReq struct {
	sessionID string
	reply     chan statusReply
}
type statusReply struct {
	running       bool
	exec          string
	args          []string
	display       string
	width, height int
}

type streamInfoReq struct {
	sessionID string
	reply     chan streamInfoReply
}
type streamInfoReply struct {
	websockifyPort string
	// generation 让 stream.go 后续上报 streamDisconnectedMsg 时能带上"这是
	// 对应哪一次拉起尝试"，防止这次 /stream 连接跨越了一次
	// session 被回收又重新 launch 的边界时，错误地改动了新一轮 session 的
	// activeStreams 计数。
	generation uint64
	err        *apiError
}

// streamDisconnectedMsg：stream.go 的 handleStream 在 handleStreamInfo 成功
// 回复之后，不管最终走成功建流还是任何一条失败路径退出，都要发恰好一次这个
// 消息，把 handleStreamInfo/handleWebsockifyRestarted 那次成功回复时预占的
// sessionState.activeStreams 还回去——预占本身发生在 reply 发出的同一条
// actor 消息处理里，不再有专门的"连接真正建立"上报（没有 streamConnectedMsg
// 这个类型了，历史上曾经有，预占改到 reply 时刻做之后就不再需要）。
type streamDisconnectedMsg struct {
	sessionID  string
	generation uint64
}

// touchBusyReq 是非阻塞 fire-and-forget 消息，见 daemonActor.touchBusyAsync。
type touchBusyReq struct{ sessionID string }

type idleTickMsg struct{ now time.Time }

// launchWorkerDone/targetExitedMsg/xvncExitedMsg/websockifyExitedMsg/
// teardownDoneMsg/websockifyRestartedMsg：worker goroutine 异步做完 I/O 后
// 回报，全部带 generation，只有 actor 自己会读它们、改状态。
type launchWorkerDone struct {
	sessionID        string
	generation       uint64
	resolvedExec     string
	args             []string
	width, height    int
	cmd              *exec.Cmd
	targetExited     <-chan error
	xvncCmd          *exec.Cmd
	xvncExited       <-chan struct{}
	websockifyCmd    *exec.Cmd
	websockifyExited <-chan struct{}
	err              *apiError
}

// xvncStartedMsg/targetStartedMsg：launchWorker 在 phaseLaunching 期间，
// Xvnc/目标进程刚起来（不是等到整次 launch 全部成功）就各发一次，让 actor
// 尽早知道这两个进程句柄——不这样做的话，sessionState.cmd/xvncCmd 要等到
// applyLaunchResult 才会被填上，中间从起进程到宽限期判定成功这段时间（正常
// 情况下 ~2s，含 fitWindow 等待更久）如果 appmirrord 自己被 SIGTERM
// （二进制升级重启），handleShutdown 遍历 targets 时看到的还是 nil 字段，
// 杀不到这些已经真实拉起的子进程，会变成孤儿一直占着 display/端口（Codex
// review 指出）。只在 generation 仍然匹配时才写入——不匹配说明这次尝试已经
// 作废（被回收/重新 launch），交给发消息的 launchWorker goroutine 自己在
// 后续失败路径里收拾，这里只需要杀掉这一个不再需要的进程，不碰当前状态。
type xvncStartedMsg struct {
	sessionID  string
	generation uint64
	cmd        *exec.Cmd
}
type targetStartedMsg struct {
	sessionID  string
	generation uint64
	cmd        *exec.Cmd
}

type targetExitedMsg struct {
	sessionID  string
	generation uint64
}
type xvncExitedMsg struct {
	sessionID  string
	generation uint64
}
type websockifyExitedMsg struct {
	sessionID  string
	generation uint64
	// websockifyGeneration 见 sessionState.websockifyGeneration 字段头注释。
	websockifyGeneration uint64
}
type teardownDoneMsg struct {
	sessionID  string
	generation uint64
}
type websockifyRestartedMsg struct {
	sessionID  string
	generation uint64
	cmd        *exec.Cmd
	exited     <-chan struct{}
	err        *apiError
}

// testRunMsg 仅供测试使用：把一个函数放到 actor 自己的 goroutine 里同步
// 执行，用来在不引入任何新锁的前提下安全地读写 sessionState 内部未导出
// 字段（白盒测试需要，比如把某个 session 的 lastBusyMs 拨到过去触发 idle
// 回收）——直接从测试 goroutine 读写会跟 actor 处理其它消息时的写入产生
// 数据竞争，这个钩子把读写也序列化进 actor 的消息队列，天然无竞争。生产
// 路径永远不会发送这个消息类型。
type testRunMsg struct {
	fn   func(*daemonActor)
	done chan struct{}
}

// shutdownMsg：进程收到 SIGTERM（main.go 的 handleGracefulShutdown）时发给
// actor，同步杀掉所有 session 当前持有的目标/Xvnc/websockify 进程组再让
// main() 退出——appmirrord 二进制升级时宿主机侧只是杀掉这个进程本身、换上
// 新二进制重新起，新进程的 actor 对旧进程管过的子进程一无所知；这些子进程
// 各自 Setpgid 独立成组，不会因为 appmirrord 自己被杀就跟着退出，会变成
// 孤儿一直占着 display/端口，下次 launch 在同一个 display 上撞车（Codex
// review 指出）。见 handleShutdown。
type shutdownMsg struct{ done chan struct{} }

// ---- 结构化错误 ----

func errLaunchInProgress(msg string) *apiError {
	return &apiError{Message: msg, Code: "launch_in_progress", Retryable: true}
}
func errCapacityExceeded(max int) *apiError {
	return &apiError{
		Message: fmt.Sprintf("已达到并发目标上限(%d)，请先关闭其他会话的电脑镜像", max),
		Code:    "capacity_exceeded",
	}
}
func errNoTarget() *apiError {
	return &apiError{Message: "没有正在运行的目标，先调用 computer launch", Code: "no_target"}
}
func errLaunchFailed(msg string) *apiError {
	return &apiError{Message: msg, Code: "launch_failed"}
}
func errInvalidRequest(msg string) *apiError {
	return &apiError{Message: msg, Code: "invalid_request"}
}

// ---- actor 本体 ----

type daemonActor struct {
	inbox   chan actorMsg
	targets map[string]*sessionState
	pool    *slotPool

	// shuttingDown/asyncWorkers 见 handleShutdown 头注释——处理"进程正在收到
	// SIGTERM 的这一刻，某个 launchWorker/websockify 重启 worker 恰好卡在
	// cmd.Start() 已经成功、但对应的 xvncStartedMsg/targetStartedMsg/
	// websockifyRestartedMsg 还没被 actor 处理到"这个窗口——这种情况下这个
	// 刚创建出来的子进程还不在任何 sessionState 里，handleShutdown 遍历
	// targets 那一轮完全看不到它，会变成孤儿（Codex review 指出）。
	shuttingDown bool
	asyncWorkers sync.WaitGroup
}

func newDaemonActor(pool *slotPool) *daemonActor {
	return &daemonActor{
		inbox:   make(chan actorMsg, 256),
		targets: make(map[string]*sessionState),
		pool:    pool,
	}
}

// touchBusyAsync 供其它 goroutine（HTTP handler 之外的路径，如 stream.go 的
// pumpWS）非阻塞地上报活跃——inbox 满时直接丢弃这次 touch，不阻塞调用方，
// 下一帧/下一次调用还会再 touch，丢一次不影响正确性。
func (a *daemonActor) touchBusyAsync(sessionID string) {
	select {
	case a.inbox <- touchBusyReq{sessionID: sessionID}:
	default:
	}
}

// run 是 actor 的唯一入口，逐条处理消息，绝不在这里做阻塞 I/O（起进程/等
// socket 就绪/等进程退出全部丢给 worker goroutine 异步做，结果通过消息
// 回传）——这样一个 session 的慢启动不会挡住 actor 处理其它 session 的请求。
func (a *daemonActor) run() {
	for msg := range a.inbox {
		switch m := msg.(type) {
		case launchReq:
			a.handleLaunch(m)
		case statusReq:
			a.handleStatus(m)
		case streamInfoReq:
			a.handleStreamInfo(m)
		case touchBusyReq:
			if s := a.targets[m.sessionID]; s != nil {
				s.lastBusyMs = time.Now().UnixMilli()
			}
		case idleTickMsg:
			a.reapIdle(m.now)
		case launchWorkerDone:
			a.applyLaunchResult(m)
		case xvncStartedMsg:
			a.handleXvncStarted(m)
		case targetStartedMsg:
			a.handleTargetStarted(m)
		case targetExitedMsg:
			a.handleTargetExited(m)
		case xvncExitedMsg:
			a.handleXvncExited(m)
		case websockifyExitedMsg:
			a.handleWebsockifyExited(m)
		case teardownDoneMsg:
			a.handleTeardownDone(m)
		case websockifyRestartedMsg:
			a.handleWebsockifyRestarted(m)
		case streamDisconnectedMsg:
			a.handleStreamDisconnected(m)
		case shutdownMsg:
			a.handleShutdown(m)
		case testRunMsg:
			m.fn(a)
			close(m.done)
		}
	}
}

func (a *daemonActor) handleLaunch(m launchReq) {
	width, height := m.width, m.height
	if width <= 0 {
		width = defaultWidth
	}
	if height <= 0 {
		height = defaultHeight
	}
	if width > maxWidth || height > maxHeight {
		m.reply <- launchReply{err: errInvalidRequest(fmt.Sprintf(
			"分辨率过大(%dx%d)，上限 %dx%d", width, height, maxWidth, maxHeight,
		))}
		return
	}
	resolved, verr := validateExec(m.exec)
	if verr != nil {
		m.reply <- launchReply{err: errInvalidRequest(verr.Error())}
		return
	}

	s := a.targets[m.sessionID]
	if s == nil {
		s = &sessionState{sessionID: m.sessionID, phase: phaseIdle, slot: -1}
		a.targets[m.sessionID] = s
	}

	switch s.phase {
	case phaseWaitingForSlot:
		m.reply <- launchReply{err: errLaunchInProgress("正在等待可用的并发目标槽位，请稍后重试")}
	case phaseLaunching:
		m.reply <- launchReply{err: errLaunchInProgress("已有一个 launch 请求正在处理中，请稍后重试")}
	case phaseStopping:
		m.reply <- launchReply{err: errLaunchInProgress("上一次回收还未完成，请稍后重试")}
	case phaseRunning:
		if s.exec == resolved && argsEqual(s.args, m.args) {
			s.lastBusyMs = time.Now().UnixMilli()
			m.reply <- launchReply{display: ":" + s.displayNum, width: s.width, height: s.height}
			return
		}
		// 同一 session、不同 exec/args 但已有目标在跑：不拒绝，直接换——
		// 调用 computer launch 本身就是一次显式、有意图的动作，不需要再
		// 加一道"先确认"的关卡。真实使用中观察到过这道关卡挡不住真实
		// 发生的事：agent 撞上拒绝之后会自己想办法把旧目标进程杀掉
		// （沙盒里它有 shell 权限，做得到），appmirrord 只是被动地对这次
		// 意外退出收尾——效果等同于换了一个，只是走的是更糙的路径，
		// 不经过 appmirrord 自己的收尾流程，agent 体感上是"莫名其妙重启
		// 了一次"。先收掉旧目标，收完直接用同一个槽位启新的，调用方全程
		// 只是等得久一点，不需要自己动手杀进程、也不需要重试。
		s.pendingLaunch = &pendingLaunchIntent{exec: resolved, args: m.args, width: width, height: height, cwd: m.cwd, reply: m.reply}
		a.beginTeardown(s, true, true, true)
	case phaseIdle:
		a.beginLaunchOrQueue(s, resolved, m.args, width, height, m.cwd, m.reply)
	}
}

// beginLaunchOrQueue 尝试给 s 分配一个槽位并起 launchWorker；池子满了但
// 找得到"没人正在看画面、最久没动静"的驱逐对象时，先异步收掉那个对象，
// 把这次的 launch 参数存进 s.pendingLaunch 排队等——等它真正腾出槽位后
// （resumeNextWaitingLaunch）恢复；实在找不到可驱逐的对象（所有槽位都
// 正被人看着）才如实拒绝。
func (a *daemonActor) beginLaunchOrQueue(s *sessionState, resolved string, args []string, width, height int, cwd string, reply chan launchReply) {
	slot := s.slot
	if slot < 0 {
		var ok bool
		slot, ok = a.pool.acquire(s.sessionID)
		if !ok {
			candidate := a.findEvictionCandidate()
			if candidate == nil {
				reply <- launchReply{err: errCapacityExceeded(a.pool.max)}
				return
			}
			s.phase = phaseWaitingForSlot
			s.pendingLaunch = &pendingLaunchIntent{exec: resolved, args: args, width: width, height: height, cwd: cwd, reply: reply}
			a.beginTeardown(candidate, true, true, true)
			return
		}
	}
	s.slot = slot
	a.startLaunchWorker(s, resolved, args, width, height, cwd, reply)
}

// findEvictionCandidate 在所有 phaseRunning 且当前没有活跃 /stream 连接
// 的会话里，挑 lastBusyMs 最老（最久没被 touch 过）的一个。找不到符合
// 条件的候选（所有正在跑的会话要么当前有人在看，要么已经在被别的驱逐/
// 排队占用）时返回 nil。
func (a *daemonActor) findEvictionCandidate() *sessionState {
	var oldest *sessionState
	for _, s := range a.targets {
		if s.phase != phaseRunning || s.activeStreams > 0 {
			continue
		}
		if oldest == nil || s.lastBusyMs < oldest.lastBusyMs {
			oldest = s
		}
	}
	return oldest
}

// startLaunchWorker 是 phaseIdle 直接有槽位可用、和排队等到槽位之后两条
// 路径共用的收尾：占好槽位、切到 phaseLaunching、起 launchWorker。
func (a *daemonActor) startLaunchWorker(s *sessionState, resolved string, args []string, width, height int, cwd string, reply chan launchReply) {
	s.activeStreams = 0
	s.generation++
	s.phase = phaseLaunching
	s.inFlightReply = reply
	gen := s.generation
	displayNum := a.pool.displayNumFor(s.slot)
	wsPort := a.pool.wsPortFor(s.slot)
	rfbPort := a.pool.rfbPortFor(s.slot)
	// Add 必须在 go 之前做——handleShutdown 那边靠 Wait() 确认"所有 worker
	// 都已经交出了它们创建的进程句柄"，如果 Add 晚于 goroutine 真正开始
	// 执行，Wait() 有极小概率在 Add 调用之前就先跑到、误判成"没有在途 worker"。
	a.asyncWorkers.Add(1)
	go launchWorker(a.inbox, &a.asyncWorkers, s.sessionID, gen, resolved, args, width, height, cwd, displayNum, wsPort, rfbPort)
}

// resumeNextWaitingLaunch 在刚释放一个槽位之后（handleTeardownDone），
// 看看有没有 session 正在 phaseWaitingForSlot 排队——如果有，把这个新腾
// 出来的槽位给它，继续走 launchWorker。map 遍历顺序随机，找到"任意一个"
// 就恢复：正常情况下同一时刻只会有很少的 session 在排队，谁先谁后不影响
// 正确性，只影响极端并发下的公平性，不值得为此再维护一个有序队列。一次
// 只恢复一个——这次释放的只有一个槽位，多个等待者留到下次有槽位释放时
// 再恢复。
func (a *daemonActor) resumeNextWaitingLaunch() {
	for _, s := range a.targets {
		if s.phase != phaseWaitingForSlot || s.pendingLaunch == nil {
			continue
		}
		newSlot, ok := a.pool.acquire(s.sessionID)
		if !ok {
			continue
		}
		intent := s.pendingLaunch
		s.pendingLaunch = nil
		s.slot = newSlot
		a.startLaunchWorker(s, intent.exec, intent.args, intent.width, intent.height, intent.cwd, intent.reply)
		return
	}
}

// launchWorker 在独立 goroutine 里做全部耗时 I/O（拉起 Xvnc/目标进程/
// websockify），不持有任何共享状态，只通过 inbox 把结果回传给 actor。
// 内部复用 xvnc.go/websockify.go 里"如何正确拉起单个进程"的既有逻辑，只是
// display 号/端口从全局单值改成了参数传入。
//
// wg 由调用方（startLaunchWorker）Add(1)，这里 defer Done()——handleShutdown
// 靠 wg.Wait() 确认所有在途 launchWorker 都已经交出（或自己收拾掉）它们
// 创建的进程句柄之后才让整个进程退出，不然 cmd.Start() 已经成功、但对应的
// xvncStartedMsg/targetStartedMsg 还没被 actor 处理到这段窗口期里创建出来
// 的子进程，会变成 handleShutdown 那一轮遍历 targets 完全看不到的孤儿
// （Codex review 指出）。
func launchWorker(inbox chan actorMsg, wg *sync.WaitGroup, sessionID string, gen uint64, resolved string, args []string, width, height int, cwd string, displayNum, wsPort string, rfbPort int) {
	defer wg.Done()
	xvncCmd, xvncExited, err := startXvnc(displayNum, width, height)
	if err != nil {
		inbox <- launchWorkerDone{sessionID: sessionID, generation: gen, err: errLaunchFailed(err.Error())}
		return
	}
	// 尽早（不等整次 launch 全部成功）把这个句柄报给 actor——见
	// xvncStartedMsg 类型头注释：这是 handleShutdown 能在 phaseLaunching
	// 期间杀到这个进程的唯一途径。
	inbox <- xvncStartedMsg{sessionID: sessionID, generation: gen, cmd: xvncCmd}

	stderr := &boundedWriter{limit: stderrCaptureLimit}
	cmd := exec.Command(resolved, args...)
	// cwd 是发起这次 launch 请求的 computer CLI 进程当时的工作目录（见
	// app.go launchRequest.Cwd 头注释）。appmirrord 是常驻进程，同一个持久
	// 沙盒容器会被多个不同 session 复用，不显式设置 cmd.Dir 的话，目标进程
	// 会默认继承 appmirrord 自己启动那一刻的 cwd——那可能是某个更早、完全
	// 不相关的 session 的工作目录，目标程序用相对路径读写文件时会读写到
	// 错误 session 的工作区（Codex review 指出，真实撞过：AFSIM 的想定/
	// 回放文件）。只在这个目录真实存在时才设置——旧版本 CLI 没有这个字段、
	// 或者目录在请求发出后被删掉这类边缘情况，退回 Go 默认行为（继承
	// appmirrord 自身 cwd），不能让一个不可靠的 cwd 参数拖累整次 launch。
	if cwd != "" {
		if info, statErr := os.Stat(cwd); statErr == nil && info.IsDir() {
			cmd.Dir = cwd
		}
	}
	cmd.Env = append(os.Environ(), "DISPLAY=:"+displayNum)
	cmd.Stdout = nil
	cmd.Stderr = stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if startErr := cmd.Start(); startErr != nil {
		// ensureXvnc 已经成功拉起的 Xvnc 不能留着不管——不收拾会在持久沙盒里
		// 一直跑到容器销毁，current 从未发布过，谁都不会去收（旧代码真实踩过
		// 的资源泄漏，见 xvnc.go 头注释）。
		killXvncProcessAndWaitForExit(xvncCmd)
		inbox <- launchWorkerDone{sessionID: sessionID, generation: gen,
			err: errLaunchFailed(fmt.Sprintf("拉起目标应用失败(%s): %v", resolved, startErr))}
		return
	}
	// 同上，目标进程一起来就报给 actor，不等宽限期判定完。
	inbox <- targetStartedMsg{sessionID: sessionID, generation: gen, cmd: cmd}

	targetDone := make(chan error, 1)
	go func() { targetDone <- cmd.Wait() }()
	// exitWatch 是发布成功之后真正用来侦测"目标退出了"的 channel，默认就是
	// cmd.Wait() 本身；daemonizing 交接成功那条分支会把它换成轮询进程组存活
	// 状态的版本（见下面注释）。
	exitWatch := (<-chan error)(targetDone)

	select {
	case werr := <-targetDone:
		// 不少桌面启动器自己会先 fork 出真正的 GUI 子进程再退出——这是正常的
		// 交接，不是失败：Setpgid 建的进程组不会因为组长（这个直接子进程）
		// 退出就跟着消失，只要被 fork 出来的 GUI 进程还在同一个组里就还活着。
		// 之前这里不分青红皂白，只要直接子进程一退出就判失败、杀掉整个进程
		// 组——连刚交接成功、正常运行的 GUI 进程也一起杀了（Codex review
		// 指出）。先看进程组里还有没有活着的成员，有就当作交接成功，直接走
		// 到下面的成功发布路径，不再等完整宽限期；组里真的空了（进程组随组长
		// 一起消失，说明没有留下任何东西）才是货真价实的启动失败。
		if processGroupAlive(cmd.Process.Pid) {
			// targetDone 这次已经被上面的 case 消费掉——cmd.Wait() 只会返回
			// 一次，之后不会再往这个 channel 发东西了，没法继续拿它侦测进程
			// 组之后真正退出的时刻（Codex review 同一条指出的后半段：不换掉
			// 这个 channel，后续 watcher 会永远收不到这个 session 的退出
			// 信号，appmirrord 也就永远不知道该收拾它）。换成轮询进程组存活
			// 状态的版本。
			exitWatch = watchProcessGroupExit(cmd.Process.Pid)
			break
		}
		msg := stderr.String()
		if stderr.Len() >= stderrCaptureLimit {
			msg += "...(截断)"
		}
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		killXvncProcessAndWaitForExit(xvncCmd)
		inbox <- launchWorkerDone{sessionID: sessionID, generation: gen,
			err: errLaunchFailed(fmt.Sprintf("目标应用启动后随即退出: %v\nstderr: %s", werr, msg))}
		return
	case <-time.After(launchGrace):
		// 宽限期内没退出，视为启动成功；真正退出由下面发布成功之后启动的
		// watcher goroutine 收尾清理状态。
	}

	if !xvncAliveFor(displayNum, xvncCmd) {
		// 宽限期这段时间里 Xvnc 有可能自己死掉（崩溃、被系统 OOM killer
		// 杀掉）。发布成功之前重新确认一次，死了的话按跟宽限期内直接退出
		// 同样的失败语义处理，不发布这次尝试——只是把窗口从两秒缩到这几行
		// 代码的执行时间，不是彻底消除竞态。
		//
		// xvncAliveFor 同时查 socket 文件和进程存活，两者任一为假就返回
		// false——socket 文件被外部删掉（比如沙盒内代码误删
		// /tmp/.X11-unix/X<display>）时，Xvnc 进程本身可能还活着，只杀目标
		// 进程不够：这个真实存活的 Xvnc 会带着它的 display/RFB 端口一起变成
		// 孤儿，而 applyLaunchResult 的失败分支会把这次占的槽位放回池子，
		// 下一个 launch 分到这个槽位、复用同一个 display 号时要么直接启动
		// 失败、要么意外连到这个孤儿上（Codex review 指出）。不管 Xvnc 到底
		// 是真死了还是只是探活判据失败，这条失败路径上都无条件收一次。
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		killXvncProcessAndWaitForExit(xvncCmd)
		inbox <- launchWorkerDone{sessionID: sessionID, generation: gen,
			err: errLaunchFailed("虚拟显示器在目标应用启动过程中意外退出，请重试")}
		return
	}

	// websockify 不在这里拉起——沿用旧代码的懒启动语义：launch 只负责
	// Xvnc + 目标应用，websockify 只在真的有人打开「电脑镜像」面板发起
	// /stream 时才由 actor.handleStreamInfo 按需拉起（见那里的注释）。这样
	// agent 只用 computer 系列命令、从不打开镜像面板的会话完全不需要
	// websockify 可用，不会仅仅因为这个二进制缺失/启动失败就让 launch 本身
	// 报错。
	inbox <- launchWorkerDone{
		sessionID: sessionID, generation: gen,
		resolvedExec: resolved, args: args, width: width, height: height,
		cmd: cmd, targetExited: exitWatch,
		xvncCmd: xvncCmd, xvncExited: xvncExited,
	}
}

// applyLaunchResult 是本次重写里唯一一处"把 worker 干完的活正式并入状态"的
// 地方，且只在 actor 这一个 goroutine 里执行——不需要像旧代码 guard 模式
// 那样在锁外重新校验一遍，因为从收到消息到处理完之间不会被别的消息打断。
func (a *daemonActor) applyLaunchResult(m launchWorkerDone) {
	s := a.targets[m.sessionID]
	if s == nil || s.generation != m.generation {
		// 这次尝试已经作废（session 被回收、或者又发起了新一轮 launch）——
		// 清理掉这个"迟到"worker 刚建出来的进程，不让它变成孤儿。
		go teardownOrphan(m.cmd, m.xvncCmd, m.websockifyCmd)
		return
	}
	reply := s.inFlightReply
	s.inFlightReply = nil
	if m.err != nil {
		s.phase = phaseIdle
		// launchWorker 在发这条失败消息之前已经自己杀掉了它期间起过的
		// Xvnc/目标进程（各条失败路径见 launchWorker），这两个字段可能是
		// handleXvncStarted/handleTargetStarted 提前写入的——清掉，不留
		// 指向已经死掉的进程的陈旧句柄。
		s.cmd, s.xvncCmd = nil, nil
		if s.slot >= 0 {
			a.pool.release(s.slot, m.sessionID)
			s.slot = -1
		}
		if reply != nil {
			reply <- launchReply{err: m.err}
		}
		return
	}

	s.phase = phaseRunning
	s.exec, s.args = m.resolvedExec, m.args
	s.width, s.height = m.width, m.height
	s.cmd, s.xvncCmd = m.cmd, m.xvncCmd
	s.websockifyCmd = nil // 懒启动，见 launchWorker 里的说明；此刻还没拉起
	s.displayNum = a.pool.displayNumFor(s.slot)
	s.websockifyPort = a.pool.wsPortFor(s.slot)
	s.rfbPort = a.pool.rfbPortFor(s.slot)
	s.lastBusyMs = time.Now().UnixMilli()

	gen, sessionID, inbox := s.generation, s.sessionID, a.inbox
	targetExited, xvncExited := m.targetExited, m.xvncExited
	go func() {
		<-targetExited
		inbox <- targetExitedMsg{sessionID: sessionID, generation: gen}
	}()
	go func() {
		<-xvncExited
		inbox <- xvncExitedMsg{sessionID: sessionID, generation: gen}
	}()

	go fitWindow(xdotoolBin, m.cmd.Process.Pid, ":"+s.displayNum, s.width, s.height)

	if reply != nil {
		reply <- launchReply{display: ":" + s.displayNum, width: s.width, height: s.height}
	}
}

// handleXvncStarted/handleTargetStarted：见 xvncStartedMsg/targetStartedMsg
// 类型头注释——只在 generation 仍然匹配时才把进程句柄提前写进
// sessionState，让 handleShutdown 在 phaseLaunching 期间也能杀到它们；
// generation 不匹配说明这次尝试已经作废，直接杀掉这一个不再需要的进程，
// 不碰当前状态（当前状态可能已经是另一次全新的尝试）。
//
// a.shuttingDown 为真时额外立刻杀掉这个刚注册的进程：这条消息处理的到达
// 时刻本身就晚于 handleShutdown 那一轮"杀掉当前 targets 里看得到的全部
// 进程"的遍历（否则 handleShutdown 早就已经杀过它了），说明这个进程是在
// shutdown 已经开始之后才真正创建出来、姗姗来迟才把自己报给 actor 的——
// 不补这一下它会活下来变成孤儿。这里只管发信号，不等它真正退出（actor
// 自己这个 goroutine 不能阻塞）——launchWorker 自己会在下一轮检查里发现
// 进程已死、正常收尾并触发 asyncWorkers.Done()，handleShutdown 那边靠
// asyncWorkers.Wait() 等它，不需要在这里重复等一次。
func (a *daemonActor) handleXvncStarted(m xvncStartedMsg) {
	s := a.targets[m.sessionID]
	if s == nil || s.generation != m.generation {
		killXvncProcessAndWaitForExit(m.cmd)
		return
	}
	s.xvncCmd = m.cmd
	if a.shuttingDown && m.cmd != nil && m.cmd.Process != nil {
		_ = m.cmd.Process.Kill()
	}
}

func (a *daemonActor) handleTargetStarted(m targetStartedMsg) {
	s := a.targets[m.sessionID]
	if s == nil || s.generation != m.generation {
		if m.cmd != nil && m.cmd.Process != nil {
			_ = syscall.Kill(-m.cmd.Process.Pid, syscall.SIGKILL)
		}
		return
	}
	s.cmd = m.cmd
	if a.shuttingDown && m.cmd != nil && m.cmd.Process != nil {
		_ = syscall.Kill(-m.cmd.Process.Pid, syscall.SIGKILL)
	}
}

// teardownOrphan 杀掉一次已经作废的 launch 尝试留下的进程，不等它们真正
// 退出（这条路径本身就是极少发生的防御性分支，不值得为它专门阻塞 actor
// 之外的又一个 goroutine太久）。
func teardownOrphan(cmd, xvncCmd, websockifyCmd *exec.Cmd) {
	if cmd != nil && cmd.Process != nil {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
	killXvncProcessAndWaitForExit(xvncCmd)
	if websockifyCmd != nil && websockifyCmd.Process != nil {
		_ = websockifyCmd.Process.Kill()
	}
}

func (a *daemonActor) handleStatus(m statusReq) {
	s := a.targets[m.sessionID]
	// 用 processGroupAlive 而不是 processAlive：目标进程可能是 daemonizing
	// 启动器，直接子进程已经退出、真正的 GUI 进程活在同一个进程组里（见
	// launchWorker 里 processGroupAlive 那段注释）——只查直接子进程会把这种
	// 场景误判成"没在跑"，明明用户还在用画面却告诉调用方 running:false。
	if s == nil || s.phase != phaseRunning || s.cmd == nil || s.cmd.Process == nil || !processGroupAlive(s.cmd.Process.Pid) {
		if s != nil {
			s.lastBusyMs = time.Now().UnixMilli()
		}
		m.reply <- statusReply{running: false}
		return
	}
	s.lastBusyMs = time.Now().UnixMilli()
	m.reply <- statusReply{
		running: true, exec: s.exec, args: s.args,
		display: ":" + s.displayNum, width: s.width, height: s.height,
	}
}

// handleStreamInfo 供 stream.go 的 handleStream 查询"这个 session 该连哪个
// websockify 端口"。websockify 单独死掉不牵连 target/xvnc（沿用旧代码
// 语义），发现死了就懒重启——真正拉起进程是慢 I/O，丢给 worker goroutine，
// 不在 actor 里同步等。
//
// 两个 /stream 请求前后脚到达同一个 session（两个浏览器标签页开着同一个
// 电脑镜像面板、或者一次断线重连撞上原连接还没判定为断开）时，第二个到达
// actor 处理的时刻，第一个 worker 可能还没跑完——不能不管，会各自起一个
// worker 去 startWebsockify、绑同一个端口，其中一个成功绑定的进程从此
// 再也没人引用，变成占着端口不放的孤儿（真实复现过的坑）。
//
// 处理方式是排队，不是像 handleLaunch 那样直接拒绝：这个函数的调用方是
// 浏览器端 noVNC 的重连逻辑（AppMirrorViewer.tsx），完全不认识
// "launch_in_progress/retryable"这套语义，收到拒绝只会按自己的指数退避
// 节奏（2s/4s/8s/15s）重新连——本来 300ms 就能等到的结果，会被拉长成以秒
// 计的等待，而且每次重连都要重新起一个 RFB 实例、重新画一次画面容器，
// 表现为连接慢、画面反复闪烁。handleLaunch 沿用现状直接拒绝是因为它的
// 调用方（computer CLI 的 ensureAlive()）自己就有一套认这个语义的重试
// 循环，两个函数面对的调用方语义不一样，不用统一成同一种应对模式。
func (a *daemonActor) handleStreamInfo(m streamInfoReq) {
	s := a.targets[m.sessionID]
	if s == nil || s.phase != phaseRunning {
		m.reply <- streamInfoReply{err: errNoTarget()}
		return
	}
	if s.websockifyCmd != nil && s.websockifyCmd.Process != nil && processAlive(s.websockifyCmd.Process.Pid) {
		s.lastBusyMs = time.Now().UnixMilli()
		// 预占：见 activeStreams 字段头注释。跟下面 handleWebsockifyRestarted
		// 里排队路径的预占是同一件事，只是这条快路径不用等 websockify 重启。
		s.activeStreams++
		m.reply <- streamInfoReply{websockifyPort: s.websockifyPort, generation: s.generation}
		return
	}
	if len(s.pendingStreamInfoReplies) > 0 {
		// 已经有一次重启在路上，把这次也挂进去等结果一起回，不重复起
		// worker。
		s.pendingStreamInfoReplies = append(s.pendingStreamInfoReplies, m.reply)
		return
	}
	s.pendingStreamInfoReplies = []chan streamInfoReply{m.reply}
	gen, sessionID := s.generation, s.sessionID
	wsPort, rfbPort := s.websockifyPort, s.rfbPort
	inbox := a.inbox
	// 同 launchWorker：让 handleShutdown 的 asyncWorkers.Wait() 也能等到这个
	// worker 交出它可能创建出的 websockify 进程句柄，覆盖同一类"cmd.Start()
	// 已经成功、但对应的 websockifyRestartedMsg 还没被 actor 处理到"窗口。
	a.asyncWorkers.Add(1)
	go func() {
		defer a.asyncWorkers.Done()
		cmd, exited, err := startWebsockify(wsPort, rfbPort)
		if err != nil {
			inbox <- websockifyRestartedMsg{sessionID: sessionID, generation: gen, err: errLaunchFailed(err.Error())}
			return
		}
		inbox <- websockifyRestartedMsg{sessionID: sessionID, generation: gen, cmd: cmd, exited: exited}
	}()
}

func (a *daemonActor) handleWebsockifyRestarted(m websockifyRestartedMsg) {
	s := a.targets[m.sessionID]
	if s == nil || s.generation != m.generation || s.phase != phaseRunning {
		// 这个 session 已经不在了（被回收、或者又发起了新一轮 launch）——
		// 排队等着的 reply 在这种情况下已经被 beginTeardown 提前打发过了
		// （见那边注释），这里只需要收拾这次 worker 自己拉起的孤儿进程。
		if m.cmd != nil && m.cmd.Process != nil {
			_ = m.cmd.Process.Kill()
		}
		return
	}
	waiters := s.pendingStreamInfoReplies
	s.pendingStreamInfoReplies = nil
	if m.err != nil {
		for _, reply := range waiters {
			reply <- streamInfoReply{err: m.err}
		}
		return
	}
	s.websockifyCmd = m.cmd
	s.lastBusyMs = time.Now().UnixMilli()
	// 换上一个新实例，见 sessionState.websockifyGeneration 字段头注释。
	s.websockifyGeneration++
	if a.shuttingDown {
		// 见 handleXvncStarted/handleTargetStarted 同样的处理：这条消息的
		// 到达时刻晚于 handleShutdown 的清理遍历，说明这个 websockify 是
		// shutdown 已经开始之后才真正拉起来的，不补这一下会变成孤儿。
		if m.cmd != nil && m.cmd.Process != nil {
			_ = m.cmd.Process.Kill()
		}
	}

	gen, wsGen, sessionID, inbox, exited := s.generation, s.websockifyGeneration, m.sessionID, a.inbox, m.exited
	go func() {
		<-exited
		inbox <- websockifyExitedMsg{sessionID: sessionID, generation: gen, websockifyGeneration: wsGen}
	}()
	for _, reply := range waiters {
		// 预占：见 activeStreams 字段头注释。每个 waiter 各自代表一次独立的
		// /stream 请求，各自要占一份，不是整批只占一次。
		s.activeStreams++
		reply <- streamInfoReply{websockifyPort: s.websockifyPort, generation: s.generation}
	}
}

// handleStreamDisconnected 把 handleStreamInfo/handleWebsockifyRestarted 那
// 次成功回复时预占的 sessionState.activeStreams 还回去（见 activeStreams 字段
// 头注释）——只在 generation 仍然匹配时才动它，防止一条跨越了"session 被
// 回收又重新 launch"边界的迟到消息，错误地改动新一轮 session 的计数（同一个
// sessionID 复用同一个 *sessionState，但 generation 变了就代表逻辑上是另
// 一次拉起，这种情况下预占早已经在 beginTeardown 里被清空/不会再被归还）。
func (a *daemonActor) handleStreamDisconnected(m streamDisconnectedMsg) {
	s := a.targets[m.sessionID]
	if s == nil || s.generation != m.generation {
		return
	}
	if s.activeStreams > 0 {
		s.activeStreams--
	}
}

// handleTargetExited/handleXvncExited/handleWebsockifyExited：目标进程/
// Xvnc/websockify 三者中任意一个意外退出的收尾入口，替代旧代码里
// xvnc.go 收尸 goroutine 那段最复杂的交叉清理（先读 guard、放锁、再交给
// killAndClearTargetIfCurrent 处理，靠加锁顺序约定避免死锁）——这里只是
// 单线程地检查 generation/phase 再决定要不要收，天然没有死锁风险。

func (a *daemonActor) handleTargetExited(m targetExitedMsg) {
	s := a.targets[m.sessionID]
	if s == nil || s.generation != m.generation || s.phase != phaseRunning {
		return
	}
	// 目标进程"自己退出"这句话只对 Setpgid 建组时的直接子进程成立——不少
	// 桌面启动器会先 fork 出真正的 GUI 子进程再退出，直接子进程（cmd.Wait()
	// 等到的就是它）退出不代表整个进程组空了，fork 出来的子进程可能还在
	// 这块虚拟屏幕上跑。这不只是 launchGrace 宽限期内才会发生的事——启动器
	// 扛过宽限期、之后才 fork 子进程再退出是同一种模式，只是晚发生而已，
	// 收尾路径要跟宽限期内那条分支一样处理，不能因为走到了这里就默认"直接
	// 子进程死了=整个目标死了"（早期实现在这两处都真实漏过，Codex review
	// 指出宽限期内那半、连带发现收尾这半也是同一个坑）。
	//
	// 先看进程组是不是还有人活着：还活着说明只是又一次"直接子进程退出、
	// 真正的 GUI 进程留在组里"的正常交接，不该现在收尾——重新挂一个轮询
	// 进程组存活状态的 watcher，等组真的空了再收到这条消息；组已经空了
	// 才是这个会话真正结束，走完整收尾（Xvnc/websockify 顺手一起收掉，
	// 否则镜像面板会一直连着一块没有任何应用的空桌面）。
	if s.cmd != nil && s.cmd.Process != nil && processGroupAlive(s.cmd.Process.Pid) {
		pid, gen, sessionID, inbox := s.cmd.Process.Pid, s.generation, s.sessionID, a.inbox
		go func() {
			<-watchProcessGroupExit(pid)
			inbox <- targetExitedMsg{sessionID: sessionID, generation: gen}
		}()
		return
	}
	a.beginTeardown(s, true, true, true)
}

func (a *daemonActor) handleXvncExited(m xvncExitedMsg) {
	s := a.targets[m.sessionID]
	if s == nil || s.generation != m.generation || s.phase != phaseRunning {
		return
	}
	// Xvnc 死了但依赖它的目标进程可能还活着，必须显式杀掉，否则变成孤儿
	// 进程继续占资源；Xvnc 自己已经死了不需要再杀一次。
	a.beginTeardown(s, true, false, true)
}

func (a *daemonActor) handleWebsockifyExited(m websockifyExitedMsg) {
	s := a.targets[m.sessionID]
	if s == nil || s.generation != m.generation {
		return
	}
	// websockifyGeneration 不匹配：这条退出消息说的是一个更早的 websockify
	// 实例，在消息送达之前就已经被 handleWebsockifyRestarted 换成了新的
	// 一个（见 sessionState.websockifyGeneration 字段头注释）——当前
	// s.websockifyCmd 是那个新实例，还活着，不能被这条迟到的旧消息清掉。
	if s.websockifyGeneration != m.websockifyGeneration {
		return
	}
	// 沿用旧代码语义：websockify 单独死掉不牵连 target/xvnc，下次
	// streamInfoReq 会发现并懒重启。
	if s.phase == phaseRunning {
		s.websockifyCmd = nil
	}
}

// handleShutdown 进程优雅退出前的最后一步：杀掉所有 session 当前持有的
// 目标/Xvnc/websockify 进程，并等所有在途的异步 worker（launchWorker、
// handleStreamInfo 里拉起 websockify 的 worker）都交出了它们各自创建的
// 进程句柄，才通知调用方（main.go）可以退出。不走 beginTeardown 那套
// phase/generation/消息回传流程——进程马上就要整个退出了，不需要再维护
// sessionState 一致性，只需要确保这些子进程不会变成下一个 appmirrord 进程
// 认不出来的孤儿。
//
// 只杀"当前 targets 里已经看得到"的进程不够：某个 launchWorker 可能正卡在
// cmd.Start() 已经成功、但对应的 xvncStartedMsg/targetStartedMsg 还没被
// actor 处理到这个窗口——这一轮遍历完全看不到它，它会变成孤儿（Codex
// review 指出）。a.shuttingDown 置为 true 之后，这类姗姗来迟的注册消息
// （handleXvncStarted/handleTargetStarted/handleWebsockifyRestarted）会在
// 写入 sessionState 的同时立刻把这个进程也杀掉；asyncWorkers.Wait() 保证
// 在真正通知 main.go 之前，所有在途 worker 都已经跑到这一步或自然收尾。
//
// Wait() 本身可能阻塞（等 launchWorker 检测到进程被杀、正常退出），所以
// 放进一个独立 goroutine 里做，不能占着 actor 自己的 run() 循环——不然
// 后续到达的 xvncStartedMsg/targetStartedMsg 这些消息永远排不上号处理，
// Wait() 反而会因为等不到对应 worker 的 Done() 而死锁。main.go 那边有
// 整体超时兜底，即使这个 goroutine 迟迟等不到也不会无限期卡住整个进程。
func (a *daemonActor) handleShutdown(m shutdownMsg) {
	a.shuttingDown = true
	for _, s := range a.targets {
		if s.cmd != nil && s.cmd.Process != nil {
			// 目标进程用 Setpgid:true 拉起（见 launchWorker），自成一个以
			// 自己 pid 命名的进程组——负数 pid 杀的是整个组，daemonizing
			// 启动器 fork 出的 GUI 子进程也在同一个组里，一并收掉。
			_ = syscall.Kill(-s.cmd.Process.Pid, syscall.SIGKILL)
		}
		if s.xvncCmd != nil && s.xvncCmd.Process != nil {
			// Xvnc（startXvnc）没有设置 Setpgid，进程组是 appmirrord 自己的
			// 那个，不是以它自己 pid 命名的组——用负数 pid 杀相当于杀一个
			// 不存在的进程组，返回 ESRCH，Xvnc 完全没被动到，appmirrord
			// 升级重启后它会带着 display/RFB 端口一直活着，新进程对它一无
			// 所知，下次 launch 在同一个槽位上直接撞车（Codex review 指出）。
			// 跟正常收尾路径（killXvncProcessAndWaitForExit）保持一致，直接
			// 杀这一个 PID，不当成进程组处理。
			_ = s.xvncCmd.Process.Kill()
		}
		if s.websockifyCmd != nil && s.websockifyCmd.Process != nil {
			_ = s.websockifyCmd.Process.Kill()
		}
	}
	go func() {
		a.asyncWorkers.Wait()
		close(m.done)
	}()
}

func (a *daemonActor) beginTeardown(s *sessionState, killTarget, killXvnc, killWs bool) {
	s.phase = phaseStopping
	// 任何还在排队等 websockify 重启结果的 /stream 请求，从这一刻起都不会
	// 再被 handleWebsockifyRestarted 正常 resolve 了（那个函数的防御分支
	// 只负责收拾孤儿进程，不知道也不该知道这个队列）——立刻用 errNoTarget
	// 打发掉，不能让调用方（stream.go 的 handleStream）永远卡在等 reply
	// 上。这次可能仍在路上的 startWebsockify 不用管，它跑完了自然会命中
	// handleWebsockifyRestarted 的防御分支被当孤儿收掉。
	for _, reply := range s.pendingStreamInfoReplies {
		reply <- streamInfoReply{err: errNoTarget()}
	}
	s.pendingStreamInfoReplies = nil
	gen, sessionID := s.generation, s.sessionID
	cmd, xvncCmd, wsCmd := s.cmd, s.xvncCmd, s.websockifyCmd
	inbox := a.inbox
	go func() {
		if killTarget && cmd != nil && cmd.Process != nil {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		}
		if killXvnc {
			killXvncProcessAndWaitForExit(xvncCmd)
		}
		if killWs && wsCmd != nil && wsCmd.Process != nil {
			_ = wsCmd.Process.Kill()
		}
		inbox <- teardownDoneMsg{sessionID: sessionID, generation: gen}
	}()
}

func (a *daemonActor) handleTeardownDone(m teardownDoneMsg) {
	s := a.targets[m.sessionID]
	if s == nil || s.generation != m.generation {
		return
	}
	if s.pendingLaunch != nil {
		// 这次回收是同一个 session 自己换目标触发的（不同 exec/args 的
		// launch 撞上已有目标在跑，见 handleLaunch 的 phaseRunning 分支）
		// ——槽位继续留给它，不释放、不从 targets 里删掉，原地起新的
		// launchWorker；不涉及池子/别的排队 session，不需要走
		// resumeNextWaitingLaunch。
		intent := s.pendingLaunch
		s.pendingLaunch = nil
		a.startLaunchWorker(s, intent.exec, intent.args, intent.width, intent.height, intent.cwd, intent.reply)
		return
	}
	if s.slot >= 0 {
		a.pool.release(s.slot, m.sessionID)
	}
	delete(a.targets, m.sessionID)
	// 刚释放的这个槽位可能正好是别的 session 在排队等的那一个（池子满了
	// 触发自动驱逐、或者单纯自然退出/idle 回收恰好让排队的请求捡到便宜）——
	// 不管这次回收是为什么触发的，都要检查一下有没有人在等。
	a.resumeNextWaitingLaunch()
}

// reapIdle 按 session 各自维护的 lastBusyMs 逐个判断空闲，替代旧代码全局
// 唯一的 atomic lastBusy——不再是"要么全体存活要么全体回收"，一个 session
// 空闲超时只影响它自己。
func (a *daemonActor) reapIdle(now time.Time) {
	if idleTimeout <= 0 {
		return
	}
	for _, s := range a.targets {
		if s.phase != phaseRunning {
			continue
		}
		// 有人正开着 /stream 在看，就算画面长时间没变化（静态界面、lastBusyMs
		// 迟迟没被 touch）也不能回收——跟 findEvictionCandidate 用的是同一条
		// "activeStreams > 0 就跳过"豁免规则（那边豁免的是"池子满了要挑一个
		// 驱逐"，这里豁免的是"空闲超时要不要自动回收"，理由相同：用户正盯着
		// 看的目标不该被悄悄杀掉，尤其可能丢未保存的状态）。
		if s.activeStreams > 0 {
			continue
		}
		if now.UnixMilli()-s.lastBusyMs > idleTimeout.Milliseconds() {
			log.Printf("会话 %s 空闲 %s 无操作，回收虚拟屏幕与目标应用", s.sessionID, idleTimeout)
			a.beginTeardown(s, true, true, true)
		}
	}
}
