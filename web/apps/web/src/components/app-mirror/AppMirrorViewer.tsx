// 沙盒通用应用镜像查看器：基于 noVNC 官方 JS 客户端封装，把 appmirrord 管理的
// 虚拟屏幕（RFB→WS）实时渲染出来，支持鼠标/键盘直接作用于远端——RFB 协议原生
// 双向，不需要像 BrowserMirror 那样自己实现输入通道/IME 代理。
//
// 会话级路由 /api/sessions/{sid}/app-mirror/stream，鉴权走 getAuthedUrl（同
// BrowserMirror 的既有约定）。空状态/连接失败展示复用 BrowserMirror 的视觉语言
// （见 design-wp2-wp3.md 第 5.3 节），不重新发明一套。
import { apiFetchResponse, getAuthedUrl } from "@/agent"
import { registerAppMirrorPopup } from "@/components/app-mirror/popup-registry"
import RFB from "@novnc/novnc"
import { ExternalLink, Loader2 } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"

type ConnState = "connecting" | "connected" | "error"

const MAX_RECONNECT_ATTEMPTS = 8
// 后端最多等待 15 秒才明确返回“恢复仍在进行”；前端必须给它留出这个窗口，
// 同时仍用有限超时兜住网络黑洞。
const HEALTH_CHECK_TIMEOUT_MS = 20_000

export function AppMirrorViewer({
  sessionId,
  standalone = false,
}: {
  sessionId: string
  /** 已经处于独立的 /app-mirror/:sessionId 页面（见 pages/AppMirrorPage.tsx）
   * 时传 true，隐藏"新窗口打开"按钮——避免在一个已经是独立窗口的页面里，
   * 还能点出另一个指向自己的窗口。放在组件内部而不是调用方各自加按钮，是
   * 因为这个组件有两个渲染入口（RightPanel.tsx 的工作台/纯聊天两种布局），
   * 按钮做进组件本身能保证两个入口自动一致，不会「改了一个入口漏了另一个」。 */
  standalone?: boolean
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const rfbRef = useRef<RFB | null>(null)
  const [state, setState] = useState<ConnState>("connecting")
  const [errorMsg, setErrorMsg] = useState("")
  // exhausted：进入了"继续自动重试没有意义，需要用户手动触发"的终态——不只是
  // "8 次重试用完"这一种情况，clean disconnect（目标被 appmirrord 空闲超时
  // 回收、代理主动关闭 WS 等）和安全协商失败同样是终态，第一版实现漏了这两条
  // 分支，只字面意义上处理了"重试耗尽"，导致这两种情况下用户卡在一段死文字、
  // 没有恢复出口（真实复现过：clean disconnect 后画面停在"连接已断开"，没有
  // 按钮）。目标应用不是常驻的（不像 browserd 那样容器创建时无条件起），大概率
  // 是被 appmirrord 的空闲超时回收了，重连按钮本身连不回一个没有目标在跑的
  // appmirrord，但用户点它至少不用刷新整个聊天页面——agent 那边重新 launch 后，
  // 点一下就能接上。
  const [exhausted, setExhausted] = useState(false)
  const [reconnectGen, setReconnectGen] = useState(0)

  const handleReconnect = useCallback(() => {
    setExhausted(false)
    setReconnectGen((g) => g + 1)
  }, [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: reconnectGen 只用作"重新连接"按钮的重触发信号，effect 体内不读它的值
  useEffect(() => {
    let cancelled = false
    let reconnectAttempts = 0
    let recoveryReconnectAttempts = 0
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let healthController: AbortController | null = null
    // noVNC 内部：安全协商失败时先派发 securityfailure，紧接着在同一次调用里
    // 触发 _fail()，_fail() 又会派发一次 unclean 的 disconnect（Codex review
    // 指出、已用真实 @novnc/novnc 源码验证——见 rfb.js _handleSecurityReason
    // 派发 securityfailure 之后立刻调用 _fail，_fail 设置 clean=false 并派发
    // disconnect）。这个 disconnect 只是安全失败的必然后续，不是一次新的、
    // 独立的意外断线，不能再走 scheduleReconnect 那条路——那样会用一次大概率
    // 还是失败的重试，把 securityfailure 已经给出的具体原因和"手动重连"按钮，
    // 短暂替换成"正在连接"的转圈；重试失败后走完 8 次指数退避（累计能拖到
    // 一分多钟），才落到 scheduleReconnect 耗尽时的通用文案，比真正的安全
    // 协商失败原因更晚出现、也更不准确。
    let securityFailed = false

    function connect() {
      if (cancelled || !containerRef.current) return
      setState("connecting")
      setErrorMsg("")
      // RFB 的构造函数会把自己的画面 <div>（含 <canvas>）appendChild 进 target，
      // disconnect() 只处理 socket/状态，不会把这个 <div> 从 DOM 里摘掉（noVNC
      // 源码 core/rfb.js 确认过）。不清空的话，每次 scheduleReconnect 重连都是
      // 往同一个容器里再叠一份新画面，旧的那份定格画面还在，新画面在它下面，
      // 表现为"重连成功了但看到的还是断线前最后一帧"，要整个组件重新挂载才会
      // 消失（Codex review 指出）。这里手动清空，保证每次 connect() 前容器里
      // 最多只有上一个 RFB 实例的画面，创建新实例前先摘掉它。
      containerRef.current.replaceChildren()
      const authed = getAuthedUrl(`/api/sessions/${sessionId}/app-mirror/stream`)
      const wsUrl = authed.replace(/^http/, "ws")
      const rfb = new RFB(containerRef.current, wsUrl)
      rfb.viewOnly = false
      rfb.scaleViewport = true
      rfb.clipViewport = false
      rfb.resizeSession = false
      // noVNC 默认 qualityLevel=6（0-9，9 最高）是给广域网/低带宽场景省流量的
      // 有损 JPEG 压缩取舍，文字这种细节丰富的内容在默认质量下会明显发糊——
      // appmirrord 和浏览器之间通常是内网/同机房连接，带宽不紧张，直接拉满画质。
      rfb.qualityLevel = 9
      rfb.addEventListener("connect", () => {
        if (cancelled) return
        reconnectAttempts = 0
        recoveryReconnectAttempts = 0
        setState("connected")
        // noVNC 首次 autoscale 发生在连接建立那一刻的容器尺寸上——如果此时面板
        // 展开动画/父级 flex 布局还没收敛到最终尺寸，缩放比例会定死在偏小的值，
        // 之后 noVNC 内部的 ResizeObserver 只在容器尺寸"相对上次记录值真的变化"
        // 时才会重新计算，容器不再变化就一直卡住（表现为默认画面小一块，手动
        // 拖宽面板才会触发一次真正的 resize、画面才跟着变大）。等一帧确保布局
        // 稳定后，用 false→true 触发一次 scaleViewport 的公开 setter 强制重算。
        requestAnimationFrame(() => {
          if (cancelled || rfbRef.current !== rfb) return
          rfb.scaleViewport = false
          rfb.scaleViewport = true
        })
      })
      rfb.addEventListener("disconnect", (e) => {
        if (cancelled) return
        setState("error")
        if (securityFailed) {
          // securityfailure 处理器已经标记终态、给出了具体原因——这次
          // disconnect 只是它必然的后续，不是一次新的意外断线，不能再触发
          // 重连（见上面 securityFailed 声明处的注释）。
          return
        }
        if (!e.detail.clean) {
          void scheduleReconnectAfterHealthCheck()
        } else {
          // clean 断开跟"重试耗尽"是同一种终态：继续自动重试没有意义，但用户
          // 手动重连仍然有效（agent 重新 launch 之后）——不能只留一段死文字。
          markExhausted("目标应用可能长时间未使用已被自动回收")
        }
      })
      rfb.addEventListener("securityfailure", (e) => {
        if (cancelled) return
        securityFailed = true
        setState("error")
        markExhausted(e.detail.reason || "安全协商失败")
      })
      rfbRef.current = rfb
    }

    function markExhausted(message: string) {
      setErrorMsg(message)
      setExhausted(true)
    }

    async function scheduleReconnectAfterHealthCheck() {
      let recovering = false
      const controller = new AbortController()
      healthController?.abort()
      healthController = controller
      const timeout = setTimeout(() => controller.abort(), HEALTH_CHECK_TIMEOUT_MS)
      try {
        const response = await apiFetchResponse(
          `/api/sessions/${sessionId}/app-mirror/health`,
          { expectOk: false, signal: controller.signal },
        )
        recovering = response.headers.get("X-Blade-Appmirrord-Recovery") === "in-progress"
      } catch {
        // 健康请求本身不可达时仍按普通断线计数，避免永久无上限重连。
      } finally {
        clearTimeout(timeout)
        if (healthController === controller) healthController = null
      }
      if (cancelled) return
      scheduleReconnect(!recovering)
    }

    function scheduleReconnect(countAgainstLimit = true) {
      if (cancelled) return
      if (countAgainstLimit && reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
        markExhausted("目标应用可能长时间未使用已被自动回收")
        return
      }
      if (countAgainstLimit) {
        reconnectAttempts += 1
        recoveryReconnectAttempts = 0
      } else {
        // 后端用 503 表示 token 自愈仍在后台进行。noVNC 不会把 WebSocket 的
        // 1013 close code 暴露给组件，只给 clean/unclean；用同一路 health
        // 状态补回这个信号。仍保持指数退避与 15s 封顶，但不消耗有限次数，
        // 避免排队较久的 warmup 尚未完成就永久停止自动恢复。
        recoveryReconnectAttempts += 1
      }
      const delayAttempt = countAgainstLimit
        ? reconnectAttempts
        : recoveryReconnectAttempts
      const delay = Math.min(1000 * 2 ** delayAttempt, 15_000)
      reconnectTimer = setTimeout(connect, delay)
    }

    connect()

    return () => {
      cancelled = true
      healthController?.abort()
      if (reconnectTimer) clearTimeout(reconnectTimer)
      rfbRef.current?.disconnect()
      rfbRef.current = null
    }
  }, [sessionId, reconnectGen])

  return (
    <div className="relative h-full w-full bg-[#1a1a1a]">
      <div ref={containerRef} className="h-full w-full" />
      {!standalone && (
        <button
          type="button"
          onClick={() => {
            // 不带 noopener/noreferrer：需要拿到 window.open 的返回引用登记进
            // popup-registry，供自动跳转逻辑查询「用户是不是已经在独立窗口里看
            // 着了」——这两个 flag 会让浏览器返回 null，无法再判活。目标是本站
            // 内部路由（/app-mirror/:sessionId），不是外部 URL，没有反向标签页
            // 劫持那类跨站风险。
            const win = window.open(`/app-mirror/${sessionId}`, "_blank")
            registerAppMirrorPopup(sessionId, win)
          }}
          title="在新窗口打开电脑镜像——可以拖到另一块显示器，不受这个面板宽度限制看得更清楚"
          className="absolute right-2 top-2 flex items-center gap-1 rounded-md border border-white/15 bg-black/60 px-2 py-1 text-[12px] text-[#c9d1d9] hover:bg-black/80"
        >
          <ExternalLink size={13} />
          新窗口打开
        </button>
      )}
      {state === "connecting" && (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 text-[13px] text-[#9aa4ae]">
          <Loader2 size={20} className="animate-spin" />
          <span>正在连接电脑镜像…</span>
        </div>
      )}
      {state === "error" && errorMsg && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
          <div className="max-w-[520px] rounded-lg border border-[#f8514955] bg-black/70 px-4 py-4 text-center text-[13px] leading-relaxed text-[#ffb4a8]">
            {exhausted ? "电脑镜像未连接" : "电脑镜像连接失败"}
            <br />
            {errorMsg}
            {exhausted && (
              <div className="mt-3">
                <button
                  type="button"
                  onClick={handleReconnect}
                  className="pointer-events-auto rounded-md border border-[#f8514966] px-3 py-1.5 text-[12px] text-[#ffb4a8] hover:bg-[#f8514922]"
                >
                  重新连接
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
