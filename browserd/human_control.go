// human_control.go：按"会话"（而不是按标签页）记录"人是不是正在接管这个浏览器"，
// 供智能体侧（chrome-cli）在动手前自动避让，避免和人手上的操作互相打架。
//
// 按会话而不是按标签页记：前端接管按钮本身就是一个全局单开关（悬浮球，不是
// "接管某个标签"），底层保护粒度要跟这个心智模型对齐——接管期间 agent 在这个
// 会话下的浏览器改写操作全部暂停，不再区分标签。旧版本按标签、按最近输入时间
// 6 秒衰减窗口判断，是为了保护"人核对 A 标签、agent 继续测 B 标签"这种并行
// 场景，但这个隔离本身并不完整：录屏依赖的前台标签（browser.go 的
// frontSnapshot）是 Chrome 进程唯一的全局资源，不是按标签隔离的，用户接管后
// 切换标签会把 agent 正在录制的标签顶到后台，"不同标签互不干扰"这条承诺从
// 一开始就没有真正成立过。改成会话级互斥用一条更严格但更简单、更容易验证
// 正确性的规则，换掉了一组需要精确判断"这次算不算冲突"的复杂规则。
//
// 设计：接管开始/结束由前端在用户点击悬浮球时显式调用 ManualControlStart/Stop
// 通知，不再依赖被动推断输入事件时间戳。agent 不会在被拦截后自行无限重试
// 等待——它会把情况报告给用户、结束当前这一轮，等待下一次外部指令（用户消息
// 或定时任务注入的消息）才会再碰浏览器，而"收到新指令"本身就是"人已经放手"
// 的充分信号（前端在这两种情况下都会调 Stop）。所以不需要额外的空闲兜底
// 超时：没有外部指令，agent 本来就没有待办的浏览器操作在等，接管状态卡在
// ON 与否没有可观察的行为差异。
package main

import (
	"net/http"
	"sync"
	"time"
)

// manualControlLeaseTTL：一个 controller 续约的最长间隔——超过这么久没收到它
// 的 start（前端在接管期间按 manualControlHeartbeatHint 提到的节奏定期重发
// start 当心跳），就认定这个客户端已经消失（关标签页/刷新页面/网络断了/
// 浏览器被强杀），自动从接管集合里过期清掉。不能只靠"退出时发一次 stop"：
// 关标签页/刷新页面时 React 的 unmount 清理不保证跑，就算跑了，页面卸载期间
// 一个普通 fetch 也不保证发得出去/发得完——这是最日常的"用完关标签页"就会
// 踩到的场景，不是罕见的崩溃（Codex review 抓到的真实 bug）。
//
// TTL 要能兜住浏览器后台标签页的定时器节流，不只是网络抖动：用户接管后把
// 标签页切到后台挂着几分钟（去处理别的事，但还想着回来接着操作），主流浏览器
// 对后台标签页的 setInterval 有"高强度节流"——挂后台超过几分钟后，不管代码
// 里写的间隔多短，实际最多每分钟才触发一次。前端 8 秒一次的心跳
// （MANUAL_CONTROL_HEARTBEAT_MS）在这种节流下会退化成一分钟一次，TTL 定得
// 比这还短，用户明明还想接管，回来时却发现 agent 已经"自作主张"恢复操作了
// （Codex review 抓到的真实 bug）。定得比浏览器最坏情况的节流间隔（约 60s）
// 更宽松，前台正常心跳时该多快过期还是多快过期（心跳间隔远小于 TTL），只是
// 多兜住"用户人还在、只是标签页在后台"这一种情况。
const manualControlLeaseTTL = 90 * time.Second

type manualControlRegistry struct {
	mu sync.Mutex
	// sessionKey -> controller -> 最近一次续约（start）时刻。用带 TTL 的租约
	// 而不是纯集合：显式 stop 仍然是立即生效的快路径（点退出按钮/面板正常
	// 卸载），TTL 只是兜底——stop 信号没送达时，租约到期自动收回，不需要
	// 无限期等一个可能永远不会到达的 stop。
	sessions map[string]map[string]time.Time
}

var manualControl = &manualControlRegistry{sessions: map[string]map[string]time.Time{}}

// recordingFinalizeErrors 存每个会话最近一次录制封盘失败的错误信息（session ->
// 错误文案），由 record.go 的 finalize() 统一写入（不管封盘失败是被接管、
// 超限还是主动 stop 触发的），供 recordingStatus() 投递给 chrome record
// status / 镜像 WS 心跳的 pong 消息——报过一次就清掉，不重复骚扰。见
// record.go 的 withFinalizeError。
var (
	recordingFinalizeErrMu  sync.Mutex
	recordingFinalizeErrors = map[string]string{}
)

// manualControlSessionKey 把空会话号归到匿名桶（本机调试用），跟 record.go 的
// recordSessionKey 同一个理由：避免所有匿名请求互相顶掉彼此的接管状态。
func manualControlSessionKey(session string) string {
	if session == "" {
		return "__anon__"
	}
	return session
}

// controller 租约而不是布尔/计数：同一会话可能同时开着两个浏览器窗口/标签页
// 都点了接管（Codex review 抓到的真实 bug）。布尔值下任何一个窗口退出接管
// 都会把整个会话标成"未接管"，另一个窗口还在转发输入、agent 却已经恢复
// 操作，两边打架——按 controller 存"谁在接管"，只有所有租约都失效才真正解除。
//
// 用 controller 而不是纯计数，是因为计数在"请求到达但响应丢失/超时"时不是
// 幂等的：前端 notifyManualControl 失败会重试同一次逻辑 start，如果第一次
// 其实已经打到 browserd 只是响应没送回来，计数会被重复 +1，之后一次真实的
// 退出接管只 -1，会话永远卡在"接管中"（Codex review 二轮又抓到的真实 bug）。
// 改成"续约同一个 controller"后，重复 start 是幂等的（只是刷新时间戳），
// 重试天然安全，不需要额外的去重/幂等键机制。
//
// controller 由前端每个 BrowserMirror 组件实例挂载时生成一次、贯穿整个
// 实例生命周期不变（见 BrowserMirror.tsx 的 controllerIdRef）——同一个实例
// 对同一次接管重复 start/stop 都是同一个 controller，天然幂等；不同实例
// （多窗口）用不同 controller，互不覆盖。
//
// 正常路径下 start/stop 天然按 1:1 配平：resumeFollow 一进来就同步把本地
// followPausedRef 置 false，退出接管的三条触发路径（点击退出按钮、agent
// 开始新一轮自动交还、面板卸载兜底释放）都先检查这个 ref 再决定要不要发
// stop，同一个客户端实例不会对同一次接管重复发 stop——这条路径上 stop 立即
// 生效，不用等 TTL。TTL 只兜住 stop 没送达的情况（见 manualControlLeaseTTL）。
func (r *manualControlRegistry) start(session, controller string) {
	key := manualControlSessionKey(session)
	r.mu.Lock()
	if r.sessions[key] == nil {
		r.sessions[key] = map[string]time.Time{}
	}
	r.sessions[key][controllerKey(controller)] = time.Now()
	r.mu.Unlock()
}

func (r *manualControlRegistry) stop(session, controller string) {
	key := manualControlSessionKey(session)
	r.mu.Lock()
	delete(r.sessions[key], controllerKey(controller))
	if len(r.sessions[key]) == 0 {
		delete(r.sessions, key) // 不接管的会话不用占地方，键不存在等价于空集合
	}
	r.mu.Unlock()
}

// active 报告该会话当前是不是人工驾驶中——即"是否该让智能体暂停对它的浏览器
// 操作"。这个值对同一会话下的所有标签一视同仁，不区分标签。顺手清掉过期
// 租约，不用额外起一个后台清扫协程——接管状态本来就是低频查询（每个会改写
// 页面的动词一次），清理成本摊到查询里可以忽略不计。
func (r *manualControlRegistry) active(session string) bool {
	key := manualControlSessionKey(session)
	now := time.Now()
	r.mu.Lock()
	defer r.mu.Unlock()
	controllers := r.sessions[key]
	live := false
	for id, seen := range controllers {
		if now.Sub(seen) > manualControlLeaseTTL {
			delete(controllers, id)
			continue
		}
		live = true
	}
	if len(controllers) == 0 {
		delete(r.sessions, key)
	}
	return live
}

// anyActive 报告是否存在任意会话正处于人工驾驶中，不区分是哪个会话——供
// ShutdownHandler 这类会波及整个共享 Chrome 进程的操作使用。持久沙盒下，
// 同一用户开着的另一个并发会话（不是发起这次 shutdown 请求的这个 session）
// 如果正在接管，这次 shutdown 也必须被挡住：Chrome 进程是所有会话共用的
// 唯一资源，不是"发起请求的这个会话没在接管就等于可以关"（Codex review 抓
// 到的真实 bug：之前误用了 active(session) 这个按会话粒度的判断——那个粒度
// 对"这个会话下的写操作该不该被挡"是对的，但 shutdown 的影响范围是全部会话，
// 不能沿用同一个粒度）。顺手清掉所有会话下的过期租约，理由同 active。
func (r *manualControlRegistry) anyActive() bool {
	now := time.Now()
	r.mu.Lock()
	defer r.mu.Unlock()
	any := false
	for key, controllers := range r.sessions {
		live := false
		for id, seen := range controllers {
			if now.Sub(seen) > manualControlLeaseTTL {
				delete(controllers, id)
				continue
			}
			live = true
		}
		if len(controllers) == 0 {
			delete(r.sessions, key)
			continue
		}
		if live {
			any = true
		}
	}
	return any
}

// controllerKey 把空/缺失的 controller 归到匿名桶——不强制要求前端一定带上
// （防御性：万一将来有别的调用方没传），但同一份匿名桶下多个真正不同的
// 客户端会互相覆盖彼此的 start/stop，退化回旧的"多窗口互相打架"问题，所以
// 正常路径（BrowserMirror.tsx）必须带上真实 controller。
func controllerKey(controller string) string {
	if controller == "" {
		return "__unknown__"
	}
	return controller
}

// ManualControlStart 供前端接管按钮点击时调用（也被前端接管期间的心跳复用，
// 见 BrowserMirror.tsx 的 MANUAL_CONTROL_HEARTBEAT_MS）：标记会话进入人工
// 驾驶状态/续约租约。
//
// 不在这里主动收尾该会话进行中的录屏——早期版本这么做过，先后踩过两类真实
// bug：① 检查接管状态和录制真正登记之间有 I/O 窗口，两个 HTTP handler 之间
// 得加锁互斥才能不漏（Codex review 两轮）；② 收尾录制要等 ffmpeg 封盘，长
// 录制可能超过 server 代理层的超时，这次调用被拖慢、前端把已经成功的接管
// 误判成失败（Codex review 三轮）。改成让录制主循环自己每秒发现"这个会话
// 被接管了"就自行收尾（见 record.go 的 overLimit），跟"录太久""太久没画面"
// 走同一套已经很成熟的自愈机制——这里不用再显式触发、不用跨 handler 加锁、
// 不用管封盘要多久，最多一秒内录制自己就会停。
func ManualControlStart(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	session := r.URL.Query().Get("session")
	controller := r.URL.Query().Get("controller")
	// 跟 shutdownGuardMu 互斥（见 sessions.go 的注释）：ShutdownHandler 在这把
	// 锁内复查过一次"有没有会话在接管"、确认没有才真正调用 Shutdown()——那一步
	// 走 CDP 优雅关闭，可能有几秒的真实网络往返。这次 start 如果恰好插在"复查
	// 通过"和"Chrome 真正关掉"之间，接管会标记成功，但共享 Chrome 已经在被摧毁
	// 的路上，用户会看到一个转瞬即逝的"接管生效了、浏览器却没了"的不一致状态
	// （Codex review 抓到的真实竞态）。拿同一把锁能让 start 老实等这次 shutdown
	// 的临界区跑完，不会插进它检查完、还没关完的那个窗口。
	shutdownGuardMu.Lock()
	manualControl.start(session, controller)
	shutdownGuardMu.Unlock()
	reply(w, nil)
}

// ManualControlStop 供前端退出接管（点击退出接管按钮，或用户向 agent 发送新
// 一轮对话消息）时调用：标记会话结束人工驾驶状态，agent 可以立即恢复操作。
func ManualControlStop(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	session := r.URL.Query().Get("session")
	controller := r.URL.Query().Get("controller")
	manualControl.stop(session, controller)
	reply(w, nil)
}

// ManualControlStatus 供 chrome-cli 在还没有具体标签可查时直接问"这个会话现在
// 是不是被接管"（Codex review 抓到的真实 bug：`chrome new` 建标签之前没有
// target_id，human_active_on(target_id) 用不了，之前完全没查这一步，接管期间
// 还能建新标签并抢前台）。会话级状态本身跟标签是否存在无关，不依赖 /tabs 里
// 已经有标签。
func ManualControlStatus(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	session := r.URL.Query().Get("session")
	writeData(w, map[string]any{"active": manualControl.active(session)})
}
