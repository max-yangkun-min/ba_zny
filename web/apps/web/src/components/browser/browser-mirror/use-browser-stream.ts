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
  const connSeriesKeyRef = useRef("")
  const lastEmuRef = useRef("")

  useEffect(() => {
    return () => {
      if (objURLRef.current) URL.revokeObjectURL(objURLRef.current)
    }
  }, [])

  const send = (o: unknown) => {
    const ws = wsRef.current
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o))
  }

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

  // biome-ignore lint/correctness/useExhaustiveDependencies: quality 变化靠 quality 消息现场切，不重连；其余依赖已在数组里
  useEffect(() => {
    if (browserDormant) return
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
      if (wsRef.current !== ws) return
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
      if (event.code === 1013) {
        reconnectTimerRef.current = setTimeout(() => setReconnectGen((g) => g + 1), 10_000)
        return
      }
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
      if (msg.type === "active") {
        const list = (msg.tabs || []) as TabInfo[]
        if (list.length) setTabs((prev) => mergeTabs(prev, list))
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
      ws.close()
    }
  }, [sessionId, target, reconnectGen, browserDormant])

  const changeQuality = (v: Quality) => {
    setQuality(v)
    try {
      localStorage.setItem(QKEY, String(v))
    } catch {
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
