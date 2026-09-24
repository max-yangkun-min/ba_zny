import { getAuthedUrl } from "@/agent"
import { isBrowserDormantError, isBrowserUnavailableError } from "@/components/browser/browser-probe"
import { copyToClipboard } from "@/lib/utils"
import { type Dispatch, type RefObject, type SetStateAction, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { type TabInfo, browserApi } from "./browser-api"
import {
  DESKTOP_VIEWPORT,
  QKEY,
  type Quality,
  isRetryableBrowserStreamError,
  isTerminalBrowserStreamError,
  mergeTabs,
} from "./browser-mirror-utils"
import type { BrowserHealth } from "./use-browser-health"

// 画面流 WebSocket：建连/退避重连、收帧渲染到 <img>、ping/码率统计、画质与视口仿真。
export function useBrowserStream({
  sessionId,
  target,
  health,
  setTabs,
  setTarget,
  followNewTab,
  followPausedRef,
  notifyManualControl,
  agentActiveRef,
}: {
  sessionId: string
  target: string
  health: BrowserHealth
  setTabs: Dispatch<SetStateAction<TabInfo[]>>
  setTarget: Dispatch<SetStateAction<string>>
  followNewTab: () => Promise<void>
  followPausedRef: RefObject<boolean>
  notifyManualControl: (op: "start" | "stop") => void
  agentActiveRef: RefObject<string>
}) {
  const {
    setConnected,
    setHealthMsg,
    browserDormant,
    browserDormantRef,
    setPollStopped,
    pollStoppedRef,
    pollFailuresRef,
    reconnectGen,
    setReconnectGen,
    reconnectAttemptsRef,
    reconnectTimerRef,
    markBrowserDormant,
    markBrowserUnavailable,
  } = health
  const imgRef = useRef<HTMLImageElement>(null)
  // 当前 img.src 指向的 blob URL：连接跨越多次 reconnect（同一 session 内切标签/掉线
  // 重连），只在被"更新的一帧"取代时才撤销；reconnect 的 cleanup 不碰它，
  // 否则会撤销一个 img 正冻结显示着的 URL——某些时机（比如面板尺寸随之调整）
  // 浏览器要重新按新尺寸取这张图，撤销过的 URL 已经失效，就会渲染成碎裂图标。
  const objURLRef = useRef<string | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const sizeRef = useRef({ w: 1280, h: 800 })
  // 只在"这个面板实例从没收到过一帧"时显示加载态；收到过第一帧之后，重连/切标签的
  // 空档改成冻结上一帧（不清 img.src），而不是每次都黑屏/闪一下——碎裂图标就是之前
  // 清 src 时短暂出现的加载失败态，冻结画面从根上不会再触发它。
  const [hasFrame, setHasFrame] = useState(false)
  const [quality, setQuality] = useState<Quality>(() => {
    const s = localStorage.getItem(QKEY)
    if (s == null || s === "auto") return "auto"
    return Number(s) || "auto"
  })
  const [levelName, setLevelName] = useState("")
  const [vp, setVp] = useState(DESKTOP_VIEWPORT)
  const [latency, setLatency] = useState<number | null>(null)
  const [bw, setBw] = useState(0)
  const [fps, setFps] = useState(0)
  const [recording, setRecording] = useState(false)
  const [recordingElapsedMs, setRecordingElapsedMs] = useState(0)
  const bytesRef = useRef(0)
  const framesRef = useRef(0)
  const connSeriesKeyRef = useRef("")  // 当前连接系列标识（sessionId|target），换系列时重置退避计数
  const lastEmuRef = useRef("")

  // 兜底：只在这个 BrowserMirror 实例真正卸载（换 session，因为有 key 会整个重新
  // 挂载；或所在面板整体关闭）时才撤销当前冻结帧的 blob URL，避免内存泄漏——
  // 中途 reconnect 不走这里，见下面 WS effect 的 cleanup 注释。
  useEffect(() => {
    return () => {
      if (objURLRef.current) URL.revokeObjectURL(objURLRef.current)
    }
  }, [])

  const send = (o: unknown) => {
    const ws = wsRef.current
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o))
  }

  // 桌面视口固定 16:10。用户拖动面板只改变画面在前端的显示尺寸，不能把远端页面
  // 拖成长条或竖条；否则同一次录屏会中途改变宽高比，而 MP4 只有一套固定画布。
  // 采集 DPR 下限设为 2：普通显示器 devicePixelRatio=1 时按 1x 渲染，文字经 JPEG
  // 压缩后发虚。强制 ≥2x 超采样（只改渲染分辨率、不改 CSS 视口/布局，也不影响点击
  // 坐标映射——帧头是 CSS 视口尺寸），文字明显更清晰。标清/自适应低档有 ladder 的
  // maxWidth 上限会把超采样帧再降回去，不增流量；只有高档（放宽了采集上限）享受到。
  const captureDpr = () => Math.max(window.devicePixelRatio || 1, 2)
  const emulatePayload = () => {
    return {
      type: "emulate",
      mobile: false,
      mw: DESKTOP_VIEWPORT.w,
      mh: DESKTOP_VIEWPORT.h,
      dpr: captureDpr(),
    }
  }

  const sendEmulate = (newSession = false) => {
    const p = emulatePayload()
    const key = JSON.stringify(p)
    if (!newSession && key === lastEmuRef.current) return
    lastEmuRef.current = key
    if (p.mw && p.mh) setVp({ w: p.mw, h: p.mh })
    send(p)
  }

  // control/target 变化、以及意外断线的退避重连（reconnectGen）才重连；
  // 画质/设备切换不重连（发消息现场切）。
  // biome-ignore lint/correctness/useExhaustiveDependencies: quality 变化靠 quality 消息现场切，不重连；其余依赖已在数组里
  useEffect(() => {
    if (browserDormant) return
    // 切会话/目标是一个全新的连接系列——重置退避计数，避免上一个系列耗尽 8 次重试后
    // 计数停在 8，导致新目标（也可能还在启动中）只连一次、不再退避重试，即使 browserd
    // 起来了也一直断开。reconnectGen 触发的重连是同一系列内的退避重试，不重置。
    const seriesKey = `${sessionId}|${target}`
    if (connSeriesKeyRef.current !== seriesKey) {
      connSeriesKeyRef.current = seriesKey
      reconnectAttemptsRef.current = 0
    }
    const params = new URLSearchParams()
    params.set("control", "1")
    if (quality === "auto") params.set("auto", "1")
    else params.set("q", String(quality))
    if (target) params.set("target", target)
    const authed = getAuthedUrl(`/api/sessions/${sessionId}/browser/stream?${params}`)
    const wsUrl = authed.replace(/^http/, "ws")
    const ws = new WebSocket(wsUrl)
    let streamFailure = false
    let streamRetry = false
    ws.binaryType = "arraybuffer"
    wsRef.current = ws
    lastEmuRef.current = ""
    const markUpstreamReachable = () => {
      if (wsRef.current !== ws) return
      pollFailuresRef.current = 0
      if (pollStoppedRef.current) {
        pollStoppedRef.current = false
        setPollStopped(false)
      }
    }
    ws.onopen = () => {
      if (wsRef.current !== ws) return // 目标已切换，这条连接已经过期
      reconnectAttemptsRef.current = 0
      setConnected(true)
      setHealthMsg("")
      sendEmulate(true)
      // browserd 自愈重启（OOM/容器侧故障）会清空它内存里的接管登记，但本地
      // followPaused 不知道——WS 连接跟着断线重连，这条连接重新 open 正是唯一
      // 能感知到"browserd 可能已经换了一个全新进程"的信号。若本地仍处于接管
      // 状态就重发一次 start：browserd 那边是 controller 集合、幂等，已经登记
      // 过时重发不会有副作用；真的丢了登记（重启后）就补上，不然 chrome-cli
      // 会看到 humanActive=false 继续操作，跟用户还在转发的输入打架（Codex
      // review 抓到的真实 bug，见 PR #1755）。
      if (followPausedRef.current) notifyManualControl("start")
    }
    ws.onclose = (event) => {
      // close() 触发的是异步关闭握手：切换 target 时旧连接的 onclose 可能在
      // 新连接已经 open 之后才触发，不加这个判断会把刚建好的健康连接误标成
      // 断开。只处理"当前仍是这条连接"的关闭事件——target/sessionId 没变化时
      // wsRef 仍指向这条连接，说明是意外断开（沙盒/browserd 还没起来、Chrome
      // 被回收重启等），不是用户切标签触发的有意关闭。
      if (wsRef.current !== ws) return
      setConnected(false)
      setRecording(false)
      setRecordingElapsedMs(0)
      browserApi<{ alive: boolean; error?: string }>(sessionId, "GET", "/health")
        .then((r) => {
          if (!r?.data?.alive) setHealthMsg(r?.data?.error || "")
        })
        .catch((error) => {
          if (isBrowserDormantError(error)) {
            markBrowserDormant()
            return
          }
          if (isBrowserUnavailableError(error)) {
            setHealthMsg((error as Error).message || "浏览器暂时连不上")
          }
        })
      if (browserDormantRef.current) return
      if (streamFailure) return
      if (streamRetry) {
        reconnectTimerRef.current = setTimeout(() => setReconnectGen((g) => g + 1), 10_000)
        return
      }
      // 后端自愈超时但仍在后台跑（不是真失败）时用 1013（Try Again Later）关闭
      // 这条连接——browserd 二进制变化且旧进程正在录屏这条自愈可达的路径最长
      // 要等 10 分钟，远超下面 8 次指数退避约 55 秒的封顶，不特殊处理的话会在
      // 修复真正完成前就用光重连预算、彻底放弃（Codex review 指出的真实问题）。
      // 用封顶间隔持续重试，不计入下面的 8 次预算。
      if (event.code === 1013) {
        reconnectTimerRef.current = setTimeout(() => setReconnectGen((g) => g + 1), 10_000)
        return
      }
      // 指数退避重连（1s/2s/4s/8s/封顶10s），最多试 8 次——面板允许在 browserd
      // 还没就绪时就挂载（RightPanel 对 503 也放行显示标签），第一次连接常常直接
      // 失败；browserd 起来通常在数秒内，不重连的话面板会一直卡在断开状态，
      // 用户得自己切走再切回来才能重新触发 effect。
      // /tabs 轮询有自己的失败计数，这里不要共用：启动期 /health 和 /tabs
      // 各打一枪就会把限额打满，把还在起的 browserd 误判成永久失败。
      if (reconnectAttemptsRef.current < 8) {
        const attempt = reconnectAttemptsRef.current
        reconnectAttemptsRef.current += 1
        const delay = Math.min(1000 * 2 ** attempt, 10_000)
        reconnectTimerRef.current = setTimeout(() => setReconnectGen((g) => g + 1), delay)
      }
    }
    ws.onmessage = (e) => {
      markUpstreamReachable()
      if (typeof e.data !== "string") {
        if (!imgRef.current) return
        const buf = e.data as ArrayBuffer
        const dv = new DataView(buf)
        const w = dv.getUint16(0, true)
        const h = dv.getUint16(2, true)
        const seq = dv.getUint16(4, true)
        sizeRef.current = { w: w || 1280, h: h || 800 }
        bytesRef.current += buf.byteLength
        framesRef.current++
        if (objURLRef.current) URL.revokeObjectURL(objURLRef.current)
        objURLRef.current = URL.createObjectURL(new Blob([new Uint8Array(buf, 6)], { type: "image/jpeg" }))
        imgRef.current.src = objURLRef.current
        setHasFrame(true)
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ack", n: seq }))
        return
      }
      const msg = JSON.parse(e.data)
      if (msg.type === "error") {
        // browserd 的通用 error 还包括 Chrome 冷却、建页、激活和 CDP 连接等
        // 临时失败，它们必须沿用既有退避重连。只有已等待完整首帧窗口仍失败时，
        // 才停下自动重试并让用户显式重新连接。
        if (isTerminalBrowserStreamError(msg)) {
          streamFailure = true
          markBrowserUnavailable(msg.msg || "浏览器画面加载失败")
        }
        if (isRetryableBrowserStreamError(msg)) {
          streamRetry = true
          setHealthMsg(msg.msg || "浏览器画面暂时不可用，正在重试")
          return
        }
        toast.error(msg.msg)
        return
      }
      if (msg.type === "pong") {
        setLatency(Math.round(performance.now() - msg.t))
        setRecording(Boolean(msg.recording))
        setRecordingElapsedMs(msg.recording ? Number(msg.elapsed_ms) || 0 : 0)
        // browserd 报过一次就会清掉（见 record.go 的 withFinalizeError），这里
        // 不用去重；只会在真出问题（磁盘满/ffmpeg 出错等）的那一次心跳里出现。
        if (msg.finalize_error) toast.error(`录屏未能正常保存：${msg.finalize_error}`)
        return
      }
      if (msg.type === "level") {
        setLevelName(msg.name || "")
        return
      }
      if (msg.type === "newtab") {
        followNewTab()
        return
      }
      // browserd 活跃标签广播：LLM chrome new/goto、外部前置标签时跟过去（自动跳转开启时）
      if (msg.type === "active") {
        const list = (msg.tabs || []) as TabInfo[]
        if (list.length) setTabs((prev) => mergeTabs(prev, list))
        // 面板内部跟随 agent 正在操作的 Chrome tab——浏览器围观的固有行为。但用户接管
        // （手动切标签 / 在页面里操作）后暂停跟随，不再强行拽走；记住 agent 活跃标签供
        // 「恢复跟随」跳回。恢复：用户点"恢复跟随"或手动切回 agent 当前标签。
        agentActiveRef.current = msg.id || ""
        if (msg.id && msg.id !== target && !followPausedRef.current) setTarget(msg.id)
        return
      }
      if (msg.type === "copied") {
        const text: string = msg.text || ""
        if (!text) {
          toast.info("没有选中的文本")
          return
        }
        void copyToClipboard(text).then((copied) => {
          if (copied) toast.success("已复制")
          else toast.error("复制失败，请手动选择文本")
        })
        return
      }
    }
    const ping = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping", t: performance.now() }))
    }, 1000)
    const meter = setInterval(() => {
      setBw(bytesRef.current)
      setFps(framesRef.current)
      bytesRef.current = 0
      framesRef.current = 0
    }, 1000)
    return () => {
      clearInterval(ping)
      clearInterval(meter)
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current)
      // 这里故意不撤销 objURLRef：它可能就是 img 当前冻结显示着的那一帧
      // （比如这个 tab 刚连上时 browserd 先给了个 home 页占位帧，agent 随即
      // 开了真正的目标页、前端跟着切 target 触发这次 reconnect）。撤销之后
      // 虽然已解码的画面当下还看得见，但面板尺寸稍后一变需要重新按新尺寸取图时，
      // 这个 URL 已经失效，就会渲染成碎裂图标——只在被"更新的一帧"取代时才撤销
      // （见 onmessage），组件真正卸载时的兜底撤销见下面单独的 effect。
      ws.close()
    }
    // sessionId/target 变化触发正常重连；reconnectGen 是 onclose 里退避定时器
    // 特意递增的重试信号，两者都需要重新建连接，quality 变化不需要（现场切）。
  }, [sessionId, target, reconnectGen, browserDormant])

  const changeQuality = (v: Quality) => {
    setQuality(v)
    try {
      localStorage.setItem(QKEY, String(v))
    } catch {
      // ignore
    }
    send(v === "auto" ? { type: "quality", auto: true } : { type: "quality", auto: false, q: v })
  }

  return {
    imgRef,
    sizeRef,
    hasFrame,
    quality,
    changeQuality,
    levelName,
    vp,
    latency,
    bw,
    fps,
    recording,
    recordingElapsedMs,
    send,
  }
}
