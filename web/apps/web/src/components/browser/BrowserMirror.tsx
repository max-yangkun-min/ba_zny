// 沙盒浏览器镜像面板：把会话沙盒里 headless Chrome 的画面实时渲染到 <img>，可接管输入。
// 移植自 Roam(ttmux) frontend/src/BrowserView.tsx，适配 Blade：会话级路由
// /api/sessions/{sid}/browser/*、apiFetch/getAuthedUrl 鉴权、sonner 提示、直接中文文案。
//
// 协议见后端 browserd screencast.go：
//   收 二进制帧 [w:u16][h:u16][seq:u16][jpeg] | {type:'level'|'pong'|'error'|'newtab'|'copied'}
//   发 {type:'nav'|'ping'|'ack'|'mouse'|'wheel'|'key'|'emulate'|'quality'|'refresh'|'copy'|'paste'}
import { apiFetch, getAuthedUrl } from "@/agent"
import { Loader2 } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"

interface TabInfo {
  id: string
  title: string
  url: string
}

type ApiResult<T> = { data?: T; error?: { message?: string } }

// 会话级 REST：走 apiFetch（正确注入 Authorization/cookie，AGENTS.md 要求；
// getAuthedUrl 的 ?token= 只对 WS 有意义）。路径带 sessionId 前缀。
async function browserApi<T>(
  sessionId: string,
  method: string,
  suffix: string,
  body?: unknown,
): Promise<ApiResult<T>> {
  const path = `/api/sessions/${sessionId}/browser${suffix}`
  const init: RequestInit = { method }
  if (body !== undefined) {
    init.body = JSON.stringify(body)
    init.headers = { "Content-Type": "application/json" }
  }
  return apiFetch<ApiResult<T>>(path, init)
}

// 清晰度档位（存 localStorage）。'auto'=自适应，数字=固定 JPEG 质量。
type Quality = number | "auto"
const QKEY = "blade.browser.quality"
const QUALITY_OPTS: { label: string; value: Quality }[] = [
  { label: "自适应", value: "auto" },
  { label: "标清", value: 50 },
  { label: "高清", value: 80 },
  { label: "超清", value: 95 },
]

function fmtRate(bytesPerSec: number) {
  if (bytesPerSec >= 1 << 20) return `${(bytesPerSec / (1 << 20)).toFixed(1)} MB/s`
  return `${Math.round(bytesPerSec / 1024)} KB/s`
}

// browserd 自带导航主页的 URL 形如 http://127.0.0.1:<port>/home；地址栏显示为空。
function isHomeUrl(u: string): boolean {
  return /^https?:\/\/127\.0\.0\.1:\d+\/home$/.test(u)
}

// 地址栏自适应 http/https：本机/内网默认 http，其余默认 https。
function smartUrl(input: string): string {
  const s = input.trim()
  if (/^[a-z]+:\/\//i.test(s)) return s
  const host = s.split("/")[0].split(":")[0].toLowerCase()
  const local =
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host.endsWith(".local") ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  return (local ? "http://" : "https://") + s
}

// Chrome 的 /json 是「最近激活在前」，不能直接当渲染序，否则新标签会插到最前面。
// 维持稳定的客户端顺序：已有 tab 保持原位；新 tab 追加末尾（符合浏览器习惯，新页在右）。
// incoming 越新越靠前，逆序遍历新 tab → 越新越靠后，冷启动 prev 为空时也对（先打开的在左）。
function mergeTabs(prev: TabInfo[], incoming: TabInfo[]): TabInfo[] {
  const byId = new Map(incoming.map((t) => [t.id, t]))
  const out: TabInfo[] = []
  for (const p of prev) {
    const cur = byId.get(p.id)
    if (cur) {
      out.push(cur)
      byId.delete(p.id)
    }
  }
  const fresh = incoming.filter((t) => byId.has(t.id))
  for (let i = fresh.length - 1; i >= 0; i--) out.push(fresh[i])
  return out
}

// 标签栏折叠成摘要行，展开后是一个纵向下拉列表；每一项占满宽度、不再横向收窄。
const tabBtn = (active: boolean): React.CSSProperties => ({
  display: "flex",
  alignItems: "center",
  gap: 6,
  width: "100%",
  height: 28,
  padding: "0 8px",
  borderRadius: 6,
  cursor: "pointer",
  userSelect: "none",
  fontSize: 12,
  background: active ? "rgba(120,130,145,0.22)" : "transparent",
  color: active ? "var(--foreground, #e6e6e6)" : "var(--muted-foreground, #9aa4ae)",
  border: `1px solid ${active ? "rgba(120,130,145,0.4)" : "transparent"}`,
})

export function BrowserMirror({ sessionId }: { sessionId: string }) {
  const imgRef = useRef<HTMLImageElement>(null)
  // 当前 img.src 指向的 blob URL：连接跨越多次 reconnect（同一 session 内切标签/掉线
  // 重连），只在被"更新的一帧"取代时才撤销；reconnect 的 cleanup 不碰它，
  // 否则会撤销一个 img 正冻结显示着的 URL——某些时机（比如面板尺寸随之调整）
  // 浏览器要重新按新尺寸取这张图，撤销过的 URL 已经失效，就会渲染成碎裂图标。
  const objURLRef = useRef<string | null>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const sizeRef = useRef({ w: 1280, h: 800 })
  const [connected, setConnected] = useState(false)
  // 只在"这个面板实例从没收到过一帧"时显示加载态；收到过第一帧之后，重连/切标签的
  // 空档改成冻结上一帧（不清 img.src），而不是每次都黑屏/闪一下——碎裂图标就是之前
  // 清 src 时短暂出现的加载失败态，冻结画面从根上不会再触发它。
  const [hasFrame, setHasFrame] = useState(false)
  const [healthMsg, setHealthMsg] = useState("")
  const [url, setUrl] = useState("")
  const addrFocused = useRef(false)
  const [tabs, setTabs] = useState<TabInfo[]>([])
  const tabsRef = useRef<TabInfo[]>([])
  const [target, setTarget] = useState("")
  // 标签栏默认折叠成一行摘要（"浏览器 · N 个页面"），点击展开成下拉列表才看到/切换
  // 具体标签；新开标签页时不自动展开——保持"agent 自己切页面，用户默认不用管"的默认态。
  const [tabListExpanded, setTabListExpanded] = useState(false)
  const tabListRef = useRef<HTMLDivElement>(null)
  // 用户接管暂停跟随：手动切标签 / 在页面里操作时暂停自动跟随，避免 agent 一动就把
  // 面板从用户正看/操作的标签强行拽回 agent 的活跃标签。用 ref 供 WS 消息回调读取
  // （避免闭包拿到过期值）；agentActiveRef 记住 agent 最近活跃标签，供"恢复跟随"跳回。
  // 恢复策略 = a 手动按钮 + b 闲置超时自动交还：停手 FOLLOW_RESUME_IDLE_MS 后自动恢复。
  const FOLLOW_RESUME_IDLE_MS = 12000
  const [followPaused, setFollowPaused] = useState(false)
  const followPausedRef = useRef(false)
  const agentActiveRef = useRef("")
  const followIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    followPausedRef.current = followPaused
  }, [followPaused])
  useEffect(() => () => {
    if (followIdleTimerRef.current) clearTimeout(followIdleTimerRef.current)
  }, [])
  const resumeFollow = () => {
    if (followIdleTimerRef.current) {
      clearTimeout(followIdleTimerRef.current)
      followIdleTimerRef.current = null
    }
    followPausedRef.current = false
    setFollowPaused(false)
    const a = agentActiveRef.current
    // 无条件切回 agent 活跃标签：不能比较闭包里的 target——pauseFollow 的闲置定时器
    // 捕获的是调度那次渲染的 resumeFollow 闭包，其 target 可能已过期（用户切到 B 后
    // 闭包 target 仍是旧的 A），若此时 agent 仍在 A 会误判 a===target 而漏掉 setTarget，
    // 面板卡在 B 交不回。React 对同值 setState 会 bail，已在该标签时不会多渲染/重连。
    if (a) setTarget(a)
  }
  const pauseFollow = () => {
    if (!followPausedRef.current) {
      followPausedRef.current = true
      setFollowPaused(true)
    }
    // (b) 每次接管操作都重置闲置计时；停手 N 秒后自动交还跟随。
    if (followIdleTimerRef.current) clearTimeout(followIdleTimerRef.current)
    followIdleTimerRef.current = setTimeout(() => {
      // 输入法组合中不能自动交还：组合期间鼠标/键盘都不会再触发 pauseFollow 重置
      // 计时，若候选词选了超过 N 秒，面板会在组合完成前被拽回 agent 标签；随后
      // compositionEnd 把攒好的文本发去当前 target，就会送进 agent 标签而不是
      // 用户正在打字的那个页面（Codex review #1330 发现）。组合中就继续续期，
      // 交还推迟到组合结束后才发生。
      if (composingRef.current) {
        pauseFollow()
        return
      }
      resumeFollow()
    }, FOLLOW_RESUME_IDLE_MS)
  }
  const [quality, setQuality] = useState<Quality>(() => {
    const s = localStorage.getItem(QKEY)
    if (s == null || s === "auto") return "auto"
    return Number(s) || "auto"
  })
  const [levelName, setLevelName] = useState("")
  const [stage, setStage] = useState({ w: 0, h: 0 })
  const [vp, setVp] = useState({ w: 1280, h: 800 })
  const [latency, setLatency] = useState<number | null>(null)
  const [bw, setBw] = useState(0)
  const [fps, setFps] = useState(0)
  const bytesRef = useRef(0)
  const framesRef = useRef(0)
  const [ripples, setRipples] = useState<{ id: number; x: number; y: number }[]>([])
  const ripIdRef = useRef(0)
  // 中文等输入法（IME）输入：普通 div 持焦时浏览器不会启动输入法组合，敲拼音只会落下
  // 原始字母。用一个视觉隐藏的 textarea 承接焦点与组合过程，组合结束后把整段文本经
  // 现有 char 消息发往远端（browserd 的 Input.insertText 支持多字符）。textarea 定位在
  // 最近一次点击处，让候选词窗口出现在输入位置附近而不是面板角落。
  const imeRef = useRef<HTMLTextAreaElement>(null)
  const composingRef = useRef(false)
  const [imePos, setImePos] = useState({ x: 8, y: 8 })
  const lastMoveRef = useRef(0)
  const dragRef = useRef({ x: 0, y: 0, active: false, moved: false })
  // 面板允许在 browserd 还没就绪（沙盒/browserd 尚未起来，探测拿到 503）时就挂载
  // （RightPanel 对"要不要显示标签"用的是更宽松的判定），第一次连接经常直接失败。
  // reconnectGen 是重试计数器，进 effect 依赖数组，配合下面的指数退避定时器触发
  // 重连；跟 target/sessionId 变化触发的"有意关闭重连"共用同一个 effect，靠
  // wsRef.current === ws 的守卫天然区分开（有意切换时 wsRef 已经指向新连接）。
  const [reconnectGen, setReconnectGen] = useState(0)
  const reconnectAttemptsRef = useRef(0)
  const connSeriesKeyRef = useRef("")  // 当前连接系列标识（sessionId|target），换系列时重置退避计数
  const reconnectTimerRef = useRef(0 as ReturnType<typeof setTimeout> | 0)
  const wheelRef = useRef({ x: 0, y: 0, dx: 0, dy: 0, m: 0, timer: 0 as ReturnType<typeof setTimeout> | 0 })
  const lastEmuRef = useRef("")
  const emuTimerRef = useRef(0 as ReturnType<typeof setTimeout> | 0)
  useEffect(() => {
    tabsRef.current = tabs
  }, [tabs])

  // 观看目标的最近使用序（MRU，队首=当前，其后=依次上一个操作过的）。关掉当前观看
  // 的标签时据此回退到"上一个操作过的标签"，而不是最新打开的那个：比如开了 5 个 tab、
  // 依次看过 tab3 再 tab2，关掉 tab2 应回到 tab3。target 每次变化把它提到队首即可维护。
  const targetMruRef = useRef<string[]>([])
  useEffect(() => {
    if (!target) return
    targetMruRef.current = [target, ...targetMruRef.current.filter((t) => t !== target)].slice(0, 32)
  }, [target])
  // 从 MRU 里挑一个仍存在于 list 的目标（排除 exclude=正在关掉的那个）；MRU 里都不在了
  // 才退化到列表首个。
  const pickFallbackTarget = (list: TabInfo[], exclude?: string): string => {
    const ids = new Set(list.map((t) => t.id))
    for (const t of targetMruRef.current) {
      if (t !== exclude && ids.has(t)) return t
    }
    return list.find((t) => t.id !== exclude)?.id || ""
  }

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const measure = () => setStage({ w: el.clientWidth, h: el.clientHeight })
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const loadTabs = async () => {
    try {
      const r = await browserApi<TabInfo[]>(sessionId, "GET", "/tabs")
      const list = r?.data || []
      setTabs((prev) => mergeTabs(prev, list))
      // 当前观看的标签还在就不动；没了（被关/被回收）则回退到 MRU 里上一个操作过的。
      setTarget((t) => (list.some((x) => x.id === t) ? t : pickFallbackTarget(list)))
    } catch {
      // 静默：轮询失败不打扰用户，靠 /health 覆盖层提示
    }
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: 仅按 sessionId 重建轮询；loadTabs 闭包读最新 state
  useEffect(() => {
    loadTabs()
    const t = setInterval(loadTabs, 3000)
    return () => clearInterval(t)
  }, [sessionId])

  const newTab = async () => {
    try {
      const known = new Set(tabs.map((t) => t.id))
      await browserApi(sessionId, "POST", "/tabs", { url: "about:blank" })
      const r = await browserApi<TabInfo[]>(sessionId, "GET", "/tabs")
      const list = r?.data || []
      setTabs((prev) => mergeTabs(prev, list))
      const fresh = list.find((t) => !known.has(t.id))
      setTarget(fresh?.id || list[list.length - 1]?.id || "")
    } catch (e) {
      toast.error((e as Error).message)
    }
  }
  // 下拉列表展开时：点击列表外或按 Esc 收起（标准下拉菜单行为）。
  useEffect(() => {
    if (!tabListExpanded) return
    const onDocClick = (e: MouseEvent) => {
      if (tabListRef.current && !tabListRef.current.contains(e.target as Node)) {
        setTabListExpanded(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setTabListExpanded(false)
    }
    document.addEventListener("mousedown", onDocClick)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("mousedown", onDocClick)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [tabListExpanded])

  // 兜底：只在这个 BrowserMirror 实例真正卸载（换 session，因为有 key 会整个重新
  // 挂载；或所在面板整体关闭）时才撤销当前冻结帧的 blob URL，避免内存泄漏——
  // 中途 reconnect 不走这里，见上面 WS effect 的 cleanup 注释。
  useEffect(() => {
    return () => {
      if (objURLRef.current) URL.revokeObjectURL(objURLRef.current)
    }
  }, [])

  const closeTab = async (id: string) => {
    // 关掉的是正在观看的标签时，先把 target 切到 MRU 里上一个操作过的标签：让镜像流
    // 立刻改连新目标，旧连接的 onclose 因 target 已变（wsRef 不再指向它）走"有意关闭"
    // 分支、不再退避重连到已删除的 target，从根上避免面板顶部弹"标签页不存在"红色报错。
    if (id === target) setTarget(pickFallbackTarget(tabs, id))
    try {
      await browserApi(sessionId, "DELETE", `/tabs/${id}`)
      await loadTabs()
    } catch (e) {
      toast.error((e as Error).message)
    }
  }

  useEffect(() => {
    if (addrFocused.current) return
    const t = tabs.find((x) => x.id === target)
    // 导航主页与空白页地址栏都显示为空
    if (t) setUrl(t.url === "about:blank" || isHomeUrl(t.url) ? "" : t.url)
  }, [target, tabs])

  const switchTab = (id: string) => {
    setTarget(id)
    browserApi(sessionId, "POST", `/tabs/${id}/activate`).catch(() => {})
  }

  // 用户手动点标签条切标签：切到 agent 当前正操作的标签 = 回到同步、恢复跟随；
  // 切到别的标签 = 视为接管，暂停跟随（否则 agent 一动就被拽回去）。
  const onUserTabClick = (id: string) => {
    switchTab(id)
    if (id === agentActiveRef.current) resumeFollow()
    else pauseFollow()
  }

  const followNewTab = async () => {
    const known = new Set(tabsRef.current.map((t) => t.id))
    for (let i = 0; i < 8; i++) {
      try {
        const r = await browserApi<TabInfo[]>(sessionId, "GET", "/tabs")
        const list = r?.data || []
        const fresh = list.find((t) => !known.has(t.id))
        if (fresh) {
          setTabs((prev) => mergeTabs(prev, list))
          switchTab(fresh.id)
          return
        }
        setTabs((prev) => mergeTabs(prev, list))
      } catch {
        // retry
      }
      await new Promise((res) => setTimeout(res, 200))
    }
  }

  const send = (o: unknown) => {
    const ws = wsRef.current
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o))
  }

  const act = async (suffix: string, body?: unknown) => {
    if (!target) return
    try {
      await browserApi(sessionId, "POST", `/tabs/${target}/${suffix}`, body)
      send({ type: "refresh" })
    } catch (e) {
      toast.error((e as Error).message)
    }
  }

  // 桌面视口：按观看区同比、宽下限 1280 覆盖远端渲染视口，整帧铺满面板。
  // 采集 DPR 下限设为 2：普通显示器 devicePixelRatio=1 时按 1x 渲染，文字经 JPEG
  // 压缩后发虚。强制 ≥2x 超采样（只改渲染分辨率、不改 CSS 视口/布局，也不影响点击
  // 坐标映射——帧头是 CSS 视口尺寸），文字明显更清晰。标清/自适应低档有 ladder 的
  // maxWidth 上限会把超采样帧再降回去，不增流量；只有高档（放宽了采集上限）享受到。
  const captureDpr = () => Math.max(window.devicePixelRatio || 1, 2)
  const emulatePayload = () => {
    const el = stageRef.current
    const pw = el ? el.clientWidth : 0
    const ph = el ? el.clientHeight : 0
    if (pw <= 0 || ph <= 0)
      return { type: "emulate", mobile: false, mw: 0, mh: 0, dpr: captureDpr() }
    const mw = Math.max(Math.round(pw), 1280)
    const mh = Math.max(1, Math.round((mw * ph) / pw))
    return { type: "emulate", mobile: false, mw, mh, dpr: captureDpr() }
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
    ws.binaryType = "arraybuffer"
    wsRef.current = ws
    lastEmuRef.current = ""
    ws.onopen = () => {
      if (wsRef.current !== ws) return // 目标已切换，这条连接已经过期
      reconnectAttemptsRef.current = 0
      setConnected(true)
      setHealthMsg("")
      sendEmulate(true)
    }
    ws.onclose = () => {
      // close() 触发的是异步关闭握手：切换 target 时旧连接的 onclose 可能在
      // 新连接已经 open 之后才触发，不加这个判断会把刚建好的健康连接误标成
      // 断开。只处理"当前仍是这条连接"的关闭事件——target/sessionId 没变化时
      // wsRef 仍指向这条连接，说明是意外断开（沙盒/browserd 还没起来、Chrome
      // 被回收重启等），不是用户切标签触发的有意关闭。
      if (wsRef.current !== ws) return
      setConnected(false)
      browserApi<{ alive: boolean; error?: string }>(sessionId, "GET", "/health")
        .then((r) => {
          if (!r?.data?.alive) setHealthMsg(r?.data?.error || "")
        })
        .catch(() => {})
      // 指数退避重连（1s/2s/4s/8s/封顶10s），最多试 8 次——面板允许在 browserd
      // 还没就绪时就挂载（RightPanel 对 503 也放行显示标签），第一次连接常常直接
      // 失败；browserd 起来通常在数秒内，不重连的话面板会一直卡在断开状态，
      // 用户得自己切走再切回来才能重新触发 effect。
      if (reconnectAttemptsRef.current < 8) {
        const attempt = reconnectAttemptsRef.current
        reconnectAttemptsRef.current += 1
        const delay = Math.min(1000 * 2 ** attempt, 10_000)
        reconnectTimerRef.current = setTimeout(() => setReconnectGen((g) => g + 1), delay)
      }
    }
    ws.onmessage = (e) => {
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
        toast.error(msg.msg)
        return
      }
      if (msg.type === "pong") {
        setLatency(Math.round(performance.now() - msg.t))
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
        navigator.clipboard?.writeText?.(text).catch(() => {})
        toast.success("已复制")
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
  }, [sessionId, target, reconnectGen])

  // biome-ignore lint/correctness/useExhaustiveDependencies: 仅观看区尺寸变化才重设视口；sendEmulate 内部去重
  useEffect(() => {
    clearTimeout(emuTimerRef.current)
    emuTimerRef.current = setTimeout(() => sendEmulate(), 300)
    return () => clearTimeout(emuTimerRef.current)
  }, [stage.w, stage.h])

  const navigate = () => {
    if (!url) return
    act("navigate", { url: smartUrl(url) })
  }

  const changeQuality = (v: Quality) => {
    setQuality(v)
    try {
      localStorage.setItem(QKEY, String(v))
    } catch {
      // ignore
    }
    send(v === "auto" ? { type: "quality", auto: true } : { type: "quality", auto: false, q: v })
  }

  const mapClientXY = (clientX: number, clientY: number) => {
    // 以 <img> 实际渲染矩形为基准：img 在 stage 里绝对定位居中（translate 居中），
    // stage 比 img 高/矮时两者左上角不重合，若用 stage 的 rect 当原点、又用 img 的
    // 尺寸算留白，点击位置会产生纵向偏移。getBoundingClientRect 拿到的是 transform
    // 之后的最终位置，正是画面元素所在矩形。img 还没挂载时退回 stage 的 rect 兜底。
    const r = imgRef.current?.getBoundingClientRect() ?? stageRef.current?.getBoundingClientRect()
    if (!r || r.width <= 0 || r.height <= 0) return { x: 0, y: 0 }
    const nw = sizeRef.current.w
    const nh = sizeRef.current.h
    // img 是 object-fit: contain：帧宽高比与元素矩形不一致时内部仍有 letterbox，
    // 先按 contain 规则算出内容区的缩放与留白，再归一化到远端帧坐标。
    const scale = Math.min(r.width / nw, r.height / nh)
    const dispW = nw * scale
    const dispH = nh * scale
    const padX = (r.width - dispW) / 2
    const padY = (r.height - dispH) / 2
    const lx = clientX - r.left
    const ly = clientY - r.top
    const fx = Math.max(0, Math.min(1, (lx - padX) / dispW))
    const fy = Math.max(0, Math.min(1, (ly - padY) / dispH))
    return { x: fx * nw, y: fy * nh }
  }
  const mapXY = (e: React.MouseEvent) => mapClientXY(e.clientX, e.clientY)

  const mods = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) =>
    (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0)

  const addRipple = (e: React.MouseEvent) => {
    const st = stageRef.current
    if (!st) return
    const r = st.getBoundingClientRect()
    const id = ++ripIdRef.current
    setRipples((rs) => [...rs, { id, x: e.clientX - r.left, y: e.clientY - r.top }])
    setTimeout(() => setRipples((rs) => rs.filter((p) => p.id !== id)), 450)
  }
  // mouseup 的坐标/修饰键读取要兼容 React 合成事件和原生 window 事件（两者结构上
  // 都有 clientX/clientY/altKey 等字段），所以用最小公分母的类型。
  type MouseLikeEvent = {
    clientX: number
    clientY: number
    altKey: boolean
    ctrlKey: boolean
    metaKey: boolean
    shiftKey: boolean
  }
  const finishMouseUp = (e: MouseLikeEvent) => {
    const pt = mapClientXY(e.clientX, e.clientY)
    send({ type: "mouse", sub: "up", x: pt.x, y: pt.y, button: "left", buttons: 0, modifiers: mods(e) })
    const d = dragRef.current
    if (d.active && d.moved) send({ type: "select", x1: d.x, y1: d.y, x2: pt.x, y2: pt.y })
    d.active = false
  }
  const onMouse = (sub: string) => (e: React.MouseEvent) => {
    e.preventDefault()
    if (sub === "up") {
      finishMouseUp(e)
      return
    }
    const pt = mapXY(e)
    const st = stageRef.current
    if (st) {
      const r = st.getBoundingClientRect()
      setImePos({ x: e.clientX - r.left, y: e.clientY - r.top })
    }
    imeRef.current?.focus({ preventScroll: true })
    addRipple(e)
    pauseFollow() // 用户在页面里点了 = 接管，暂停自动跟随（否则 agent 一动就被拽走）
    dragRef.current = { x: pt.x, y: pt.y, active: true, moved: false }
    send({ type: "mouse", sub, x: pt.x, y: pt.y, button: "left", buttons: 1, modifiers: mods(e) })
  }
  // 在图片区域内按下、拖到区域外再松手时，浏览器把 mouseup 派发给光标当时所在的
  // 元素而不是 img——只在 img 上挂 onMouseUp 完全收不到这个事件，远端页面收到
  // mousePressed 却永远等不到配对的 mouseReleased，滑块/拖拽类组件会一直卡在
  // "按住"状态。用 window 兜底：只在确实有一次拖拽在途（dragRef.active）时才处理，
  // 不干扰面板之外无关的 mouseup。
  // biome-ignore lint/correctness/useExhaustiveDependencies: finishMouseUp 闭包读最新 send/mapClientXY，仅挂载一次
  useEffect(() => {
    const onWindowMouseUp = (e: MouseEvent) => {
      if (!dragRef.current.active) return
      finishMouseUp(e)
    }
    window.addEventListener("mouseup", onWindowMouseUp)
    return () => window.removeEventListener("mouseup", onWindowMouseUp)
  }, [])
  const onMove = (e: React.MouseEvent) => {
    const now = performance.now()
    if (now - lastMoveRef.current < 45) return
    lastMoveRef.current = now
    const pt = mapXY(e)
    send({ type: "mouse", sub: "move", x: pt.x, y: pt.y, buttons: e.buttons, modifiers: mods(e) })
    const d = dragRef.current
    if (d.active && e.buttons & 1 && Math.abs(pt.x - d.x) + Math.abs(pt.y - d.y) > 3) {
      d.moved = true
      send({ type: "select", x1: d.x, y1: d.y, x2: pt.x, y2: pt.y })
    }
  }
  const queueWheel = (x: number, y: number, deltaX: number, deltaY: number, modifiers = 0) => {
    const w = wheelRef.current
    w.x = x
    w.y = y
    w.dx += deltaX
    w.dy += deltaY
    w.m = modifiers
    if (!w.timer) {
      w.timer = setTimeout(() => {
        send({ type: "wheel", x: w.x, y: w.y, deltaX: w.dx, deltaY: w.dy, modifiers: w.m })
        w.dx = 0
        w.dy = 0
        w.timer = 0
      }, 40)
    }
  }
  const onWheel = (e: React.WheelEvent) => {
    const { x, y } = mapXY(e as unknown as React.MouseEvent)
    queueWheel(x, y, e.deltaX, e.deltaY, mods(e))
  }
  const copySelection = () => send({ type: "copy" })
  const pasteFromClipboard = () => {
    const p = navigator.clipboard?.readText?.()
    if (!p) {
      send({ type: "paste" })
      return
    }
    p.then(
      (text) => send(text ? { type: "paste", text } : { type: "paste" }),
      () => send({ type: "paste" }),
    )
  }
  // 组合结束（或非组合的文本插入，如 macOS 长按选音标）后，把 textarea 里攒出的整段
  // 文本一次发往远端。组合中的退格/选词等按键都由输入法在本地消费，不会到这里。
  const flushIme = () => {
    const ta = imeRef.current
    if (!ta || !ta.value) return
    send({ type: "key", sub: "char", text: ta.value })
    ta.value = ""
  }
  const onKey = (e: React.KeyboardEvent) => {
    pauseFollow() // 用户在页面里敲键 = 接管，暂停自动跟随
    // 输入法组合中：按键属于输入法（key 为 "Process"/keyCode 229），不转发也不
    // preventDefault，否则组合被打断；组合结果统一由 flushIme 发送。
    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return
    const mod = e.ctrlKey || e.metaKey
    if (mod && (e.key === "v" || e.key === "V")) {
      e.preventDefault()
      pasteFromClipboard()
      return
    }
    if (mod && (e.key === "c" || e.key === "C")) {
      e.preventDefault()
      copySelection()
      return
    }
    e.preventDefault()
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
      send({ type: "key", sub: "char", text: e.key })
      return
    }
    send({ type: "key", sub: "down", key: e.key, modifiers: mods(e) })
    send({ type: "key", sub: "up", key: e.key, modifiers: mods(e) })
  }

  const toolBtn: React.CSSProperties = {
    height: 26,
    minWidth: 26,
    padding: "0 8px",
    fontSize: 12,
    borderRadius: 6,
    border: "1px solid var(--border, #3d444d)",
    background: "transparent",
    color: "var(--muted-foreground, #9aa4ae)",
    cursor: "pointer",
  }

  return (
    <div
      className="browser-mirror"
      style={{ display: "flex", flexDirection: "column", height: "100%" }}
    >
      {/* 标签栏 */}
      <div
        className="browser-mirror-tab-row"
        style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 8px 0", flex: "0 0 auto" }}
      >
        {/* 默认折叠成一行摘要，不直接罗列每个标签；点开才是纵向下拉列表 */}
        <div ref={tabListRef} style={{ position: "relative", flex: 1, minWidth: 0 }}>
          <button
            type="button"
            onClick={() => setTabListExpanded((v) => !v)}
            style={{
              ...toolBtn,
              display: "flex",
              alignItems: "center",
              gap: 6,
              width: "100%",
              maxWidth: 220,
              height: 28,
              justifyContent: "flex-start",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            <span style={{ fontSize: 9 }}>{tabListExpanded ? "▾" : "▸"}</span>
            浏览器 · {tabs.length} 个页面
          </button>
          {tabListExpanded ? (
            <div
              style={{
                position: "absolute",
                top: "calc(100% + 4px)",
                left: 0,
                zIndex: 20,
                width: 260,
                maxHeight: 280,
                overflowY: "auto",
                display: "flex",
                flexDirection: "column",
                gap: 2,
                padding: 4,
                borderRadius: 8,
                // 这几个 token 存的是裸 HSL 三元组（见 app.css :root），必须 hsl(var(...)) 包一层
                // 才是合法颜色值；直接 var(--x, fallback) 会因为 --x 本身"有定义但不是颜色"而判定
                // 无效值，兜底色不生效——background 摔回初始值透明，边框/文字凑巧靠继承没露馅。
                border: "1px solid hsl(var(--border))",
                background: "hsl(var(--popover))",
                boxShadow: "0 8px 24px rgba(0,0,0,0.35)",
              }}
            >
              {tabs.map((tab) => (
                <div
                  key={tab.id}
                  // biome-ignore lint/a11y/useSemanticElements: 标签内含独立的关闭 button，不能整体用 button（button 不可嵌套）
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    onUserTabClick(tab.id)
                    setTabListExpanded(false)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      onUserTabClick(tab.id)
                      setTabListExpanded(false)
                    }
                  }}
                  title={tab.url}
                  style={tabBtn(tab.id === target)}
                >
                  <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {tab.title || tab.url || "about:blank"}
                  </span>
                  <button
                    type="button"
                    aria-label="关闭标签页"
                    onClick={(e) => {
                      e.stopPropagation()
                      closeTab(tab.id)
                    }}
                    onMouseDown={(e) => e.stopPropagation()}
                    style={{
                      flex: "0 0 auto",
                      width: 16,
                      height: 16,
                      lineHeight: "15px",
                      textAlign: "center",
                      borderRadius: 4,
                      border: "none",
                      background: "transparent",
                      color: "inherit",
                      cursor: "pointer",
                    }}
                  >
                    ×
                  </button>
                </div>
              ))}
              <button
                type="button"
                onClick={newTab}
                title="新建标签页"
                style={{ ...toolBtn, border: "none", width: "100%", height: 28, fontSize: 14 }}
              >
                + 新建标签页
              </button>
            </div>
          ) : null}
        </div>
        {followPaused ? (
          <button
            type="button"
            onClick={resumeFollow}
            title="已暂停跟随 agent 的标签（你正在接管）。点此恢复自动跟随，或停手片刻后自动恢复。"
            style={{
              ...toolBtn,
              flex: "0 0 auto",
              whiteSpace: "nowrap",
              height: 26,
              padding: "0 10px",
              color: "var(--primary, #1f6feb)",
              borderColor: "var(--primary, #1f6feb)",
            }}
          >
            ▶ 跟随 Agent
          </button>
        ) : null}
        <div
          className="browser-mirror-status"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            flex: "0 0 auto",
            fontSize: 12,
            color: "var(--muted-foreground, #9aa4ae)",
            whiteSpace: "nowrap",
            fontVariantNumeric: "tabular-nums",
          }}
        >
          <span
            style={{
              fontSize: 11,
              padding: "1px 6px",
              borderRadius: 4,
              color: connected ? "#4ade80" : "#f87171",
              border: `1px solid ${connected ? "#4ade8055" : "#f8717155"}`,
            }}
          >
            {connected ? "已连接" : "未连接"}
          </span>
          {quality === "auto" && levelName ? (
            <>
              <span style={{ color: "#58a6ff" }}>{levelName}</span>
              <span>·</span>
            </>
          ) : null}
          <span style={{ display: "inline-block", minWidth: "3em", textAlign: "right" }}>
            {latency == null ? "—" : `${latency}ms`}
          </span>
          <span>·</span>
          <span style={{ display: "inline-block", minWidth: "5.5em", textAlign: "right" }}>
            {fmtRate(bw)}
          </span>
          <span>·</span>
          <span style={{ display: "inline-block", minWidth: "2.5em", textAlign: "right" }}>{fps}fps</span>
        </div>
      </div>
      {/* 地址栏 */}
      <div
        className="browser-mirror-address-row"
        style={{ display: "flex", alignItems: "center", gap: 4, padding: "6px 8px", flex: "0 0 auto" }}
      >
        <button type="button" onClick={() => act("back")} title="后退" style={toolBtn}>
          ←
        </button>
        <button type="button" onClick={() => act("forward")} title="前进" style={toolBtn}>
          →
        </button>
        <button type="button" onClick={() => act("reload")} title="刷新" style={toolBtn}>
          ⟳
        </button>
        <button
          type="button"
          onClick={() => act("navigate", { url: "home" })}
          title="回到导航起始页"
          style={{ ...toolBtn, display: "inline-flex", alignItems: "center", justifyContent: "center" }}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" width={14} height={14} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" style={{ display: "block" }}>
            <path d="M3 11.5 L12 4 L21 11.5" />
            <path d="M5.5 10 V19.5 H18.5 V10" />
          </svg>
        </button>
        <input
          placeholder="输入网址后回车，如 http://localhost:5173"
          value={url}
          style={{
            // 不设 maxWidth：让输入框吃掉行内剩余空间，「前往」和画质档才能像上面
            // 状态行一样贴住面板右边界（marginLeft:auto 会在宽面板上拉出巨大空隙，
            // 不设上限则输入框自己撑满，画质档紧跟在后面，天然贴右）。
            flex: "1 1 260px",
            minWidth: 160,
            height: 26,
            padding: "0 8px",
            fontSize: 12,
            borderRadius: 6,
            border: "1px solid var(--border, #3d444d)",
            background: "var(--background, #1c2128)",
            color: "var(--foreground, #e6e6e6)",
          }}
          onChange={(e) => setUrl(e.target.value)}
          onFocus={() => {
            addrFocused.current = true
          }}
          onBlur={() => {
            addrFocused.current = false
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") navigate()
          }}
        />
        <button type="button" onClick={navigate} style={toolBtn}>
          前往
        </button>
        <div style={{ display: "flex" }}>
          {QUALITY_OPTS.map((o) => {
            const on = quality === o.value
            return (
              <button
                type="button"
                key={String(o.value)}
                onClick={() => changeQuality(o.value)}
                style={{
                  ...toolBtn,
                  borderRadius: 0,
                  ...(on ? { background: "#1f6feb", borderColor: "#1f6feb", color: "#fff", fontWeight: 700 } : {}),
                }}
              >
                <span className="browser-mirror-quality-label" data-short-label={o.label.slice(0, 1)}>
                  {o.label}
                </span>
              </button>
            )
          })}
        </div>
      </div>
      <style>{`
        .bv-ripple{position:absolute;width:14px;height:14px;margin:-7px 0 0 -7px;border-radius:50%;
          border:2px solid #58a6ff;pointer-events:none;animation:bvRip .45s ease-out forwards;}
        @keyframes bvRip{from{transform:scale(.3);opacity:.9}to{transform:scale(2.6);opacity:0}}
      `}</style>
      <div
        ref={stageRef}
        role="application"
        aria-label="浏览器镜像画面（可点击、输入接管）"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: 舞台需要捕获键盘输入转发给远端浏览器
        tabIndex={0}
        onKeyDown={onKey}
        onWheel={onWheel}
        style={{
          flex: 1,
          minHeight: 0,
          background: "#000",
          overflow: "hidden",
          position: "relative",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          outline: "none",
          touchAction: "none",
        }}
      >
        <img
          ref={imgRef}
          draggable={false}
          alt="浏览器镜像画面"
          onMouseDown={onMouse("down")}
          onMouseUp={onMouse("up")}
          onMouseMove={onMove}
          style={{
            position: "absolute",
            left: "50%",
            top: "50%",
            width: stage.w,
            height: Math.round((stage.w * vp.h) / vp.w),
            objectFit: "contain",
            transform: "translate(-50%, -50%)",
            // 还没收到过第一帧时 src 是空的，裸 <img> 会露出浏览器自己的"图片裂开"占位图标
            // （光有 alt 文字撑不住）；先藏起来，只让下面的加载态展示，第一帧一到就正常显形。
            visibility: hasFrame ? "visible" : "hidden",
          }}
        />
        {/* 这个面板实例还没收到过任何一帧时才显示——收到第一帧之后哪怕重连也保持
            冻结上一帧，不会再露出这个加载态 */}
        {!hasFrame ? (
          <div
            style={{
              position: "absolute",
              inset: 0,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 8,
              color: "#9aa4ae",
              fontSize: 13,
              pointerEvents: "none",
            }}
          >
            <Loader2 size={20} className="animate-spin" />
            <span>正在连接浏览器…</span>
          </div>
        ) : null}
        <textarea
          ref={imeRef}
          aria-label="键盘输入代理（承接输入法组合）"
          tabIndex={-1}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          onCompositionStart={() => {
            composingRef.current = true
          }}
          onCompositionEnd={() => {
            composingRef.current = false
            flushIme()
            pauseFollow() // 组合结束后重新起一个完整的闲置窗口，而不是沿用组合期间续期剩下的零头
          }}
          onInput={() => {
            // 组合中的中间态（isComposing 的 input 事件）不发；只有非组合插入
            //（如 macOS 长按选音标）才在这里落地。
            if (!composingRef.current) flushIme()
          }}
          onBlur={() => {
            // 失焦时丢弃半截组合，避免残留拼音在下次聚焦时被误发到远端。
            composingRef.current = false
            if (imeRef.current) imeRef.current.value = ""
          }}
          style={{
            position: "absolute",
            left: imePos.x,
            top: imePos.y,
            width: 2,
            height: 2,
            opacity: 0,
            padding: 0,
            border: "none",
            outline: "none",
            resize: "none",
            overflow: "hidden",
            background: "transparent",
            caretColor: "transparent",
            pointerEvents: "none",
          }}
        />
        {ripples.map((p) => (
          <span key={p.id} className="bv-ripple" style={{ left: p.x, top: p.y }} />
        ))}
        {!connected && healthMsg && (
          <div
            style={{
              position: "absolute",
              inset: 0,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: 24,
              pointerEvents: "none",
            }}
          >
            <div
              style={{
                maxWidth: 520,
                padding: "12px 16px",
                borderRadius: 8,
                background: "rgba(0,0,0,.72)",
                border: "1px solid #f8514955",
                color: "#ffb4a8",
                fontSize: 13,
                lineHeight: 1.6,
                textAlign: "center",
              }}
            >
              浏览器启动失败
              <br />
              {healthMsg}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
