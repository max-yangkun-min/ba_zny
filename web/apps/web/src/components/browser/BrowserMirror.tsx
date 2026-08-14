// 沙盒浏览器镜像面板：把会话沙盒里 headless Chrome 的画面实时渲染到 <img>，可接管输入。
// 移植自 Roam(ttmux) frontend/src/BrowserView.tsx，适配 Blade：会话级路由
// /api/sessions/{sid}/browser/*、apiFetch/getAuthedUrl 鉴权、sonner 提示、直接中文文案。
//
// 协议见后端 browserd screencast.go：
//   收 二进制帧 [w:u16][h:u16][seq:u16][jpeg] | {type:'level'|'pong'|'error'|'newtab'|'copied'}
//   发 {type:'nav'|'ping'|'ack'|'mouse'|'wheel'|'key'|'emulate'|'quality'|'refresh'|'copy'|'paste'}
import { apiFetch, getAuthedUrl, useChatStore } from "@/agent"
import {
  BROWSER_POLL_FAIL_LIMIT,
  isBrowserDormantError,
  isBrowserUnavailableError,
  nextBrowserPollDelayMs,
} from "@/components/browser/browser-probe"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ArrowRight, Bot, ChevronDown, Hand, Loader2 } from "lucide-react"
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

const DESKTOP_VIEWPORT = { w: 1280, h: 800 }

function fmtRecordingTime(elapsedMs: number) {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
}

function fmtRate(bytesPerSec: number) {
  if (bytesPerSec >= 1 << 20) return `${(bytesPerSec / (1 << 20)).toFixed(1)} MB/s`
  return `${Math.round(bytesPerSec / 1024)} KB/s`
}

// 延迟/码率/fps 每帧都在变，位数也跟着变（7ms 和 156ms 宽度不一样）。外面套一个
// 固定 width（不是 minWidth——minWidth 只挡下限，数值一多还是会把盒子撑宽）+
// overflow hidden，渲染宽度彻底跟内容脱钩，挨着它的 flex 兄弟（比如地址栏里的
// 「前往」）就不会被带着左右跳。正常取值范围内不会触发裁切，只有极端值才会被
// 吃掉开头几位，可接受。inline-flex + justifyContent:flex-end 让内容贴着盒子
// 右边界（配合盒子本身贴着面板右侧 padding，数字就是顶到头的），gap 撑开三段
// 之间的间隔——原来单靠一个空格字符分隔「·」，挤在一起看不清。
function ConnStats({ latency, bw, fps }: { latency: number | null; bw: number; fps: number }) {
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "flex-end",
        gap: 6,
        width: "12.5em",
        overflow: "hidden",
        whiteSpace: "nowrap",
      }}
    >
      <span>{latency == null ? "—" : `${latency}ms`}</span>
      <span>·</span>
      <span>{fmtRate(bw)}</span>
      <span>·</span>
      <span>{fps}fps</span>
    </span>
  )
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

// 标签等宽平分可用空间（对齐主流浏览器行为：标签数少时撑满整行、一起变宽；
// 撑到上限后多出的空间才留白；标签数多到连最小宽度都塞不下再靠横向滚动兜底）。
// flexBasis 用 0 而不是 auto——否则标题长的标签会在“分配多余空间”时抢到更多
// 宽度，标题短的反而更窄，跟真实浏览器里“新开的标签一律等宽”对不上。
const tabBtn = (active: boolean): React.CSSProperties => ({
  display: "flex",
  alignItems: "center",
  gap: 6,
  flex: "1 1 0",
  minWidth: 72,
  maxWidth: 180,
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
  const [browserDormant, setBrowserDormant] = useState(false)
  const browserDormantRef = useRef(false)
  const [pollStopped, setPollStopped] = useState(false)
  const pollStoppedRef = useRef(false)
  const pollFailuresRef = useRef(0)
  const [url, setUrl] = useState("")
  const addrFocused = useRef(false)
  const [tabs, setTabs] = useState<TabInfo[]>([])
  const tabsRef = useRef<TabInfo[]>([])
  const [target, setTarget] = useState("")
  // 两个全局模式：Agent 模式（默认，画面只读——人在上面点/敲都不会转发到远端页面，
  // 也不会触发接管，面板照常跟着 agent 正操作的标签走）/ 手动模式（人已经显式点过
  // "手动模式"按钮，真正接管了输入，面板不再被 agent 的标签切换拽走）。切换只能靠
  // 这一个全局按钮，没有任何隐式触发（不因为点了画面、切了标签条、敲了键就自动
  // 接管）——之前有过按"人在画面里点/敲"自动切换的版本，会导致 agent 正在干活时
  // 被随手一点就打断，且很容易因为切标签条之类的操作把模式带到跟直觉不符的状态
  // （同一次会话，看 A 标签是"Agent 模式"、看 B 标签又变成"手动模式"）。用 ref
  // 供 WS 消息回调读取（避免闭包拿到过期值）；agentActiveRef 记住 agent 最近活跃
  // 标签，供切回时跳回。
  const [followPaused, setFollowPaused] = useState(false)
  const followPausedRef = useRef(false)
  const agentActiveRef = useRef("")
  useEffect(() => {
    followPausedRef.current = followPaused
  }, [followPaused])
  const resumeFollow = () => {
    followPausedRef.current = false
    setFollowPaused(false)
    const a = agentActiveRef.current
    // 无条件切回 agent 活跃标签：不能比较闭包里的 target——旧版本这里曾用定时器
    // 触发，闭包里的 target 可能已过期；现在是按钮直接调用，同理保留"无条件切"更稳。
    // React 对同值 setState 会 bail，已在该标签时不会多渲染/重连。
    if (a) setTarget(a)
  }
  const pauseFollow = () => {
    if (!followPausedRef.current) {
      followPausedRef.current = true
      setFollowPaused(true)
    }
  }
  // agent 开始新一轮执行时，如果面板还停在手动模式（人之前接管、后来没手动切回），
  // 自动切回 Agent 模式——不能让"人之前随手留下的手动模式"卡住 agent 接下来的操作。
  // 只在 false→true 的上升沿触发一次，不在持续 streaming 期间反复调用。
  const wasStreamingRef = useRef(false)
  const isStreaming = useChatStore((state) => state.isStreaming[sessionId] ?? false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: resumeFollow 闭包读最新 ref，仅按 isStreaming 触发
  useEffect(() => {
    if (isStreaming && !wasStreamingRef.current && followPausedRef.current) {
      // 手动模式下鼠标键正按着（拖拽/框选中途）时如果直接切到 Agent 模式，
      // sendControl 会因为模式已经切过去而吞掉随后真实发生的 mouseup——远端页面
      // 收到过 mousePressed 却永远等不到配对的 mouseReleased，滑块/拖拽/框选类
      // 组件会卡在"按住"状态，直到下一次输入才可能被间接重置。切模式之前，趁
      // 还在手动模式（sendControl 还放行）先把这次按下补一个释放。
      const d = dragRef.current
      if (d.active) {
        sendControl({ type: "mouse", sub: "up", x: d.x, y: d.y, button: "left", buttons: 0, modifiers: 0 })
        d.active = false
      }
      resumeFollow()
    }
    wasStreamingRef.current = isStreaming
  }, [isStreaming])
  const [quality, setQuality] = useState<Quality>(() => {
    const s = localStorage.getItem(QKEY)
    if (s == null || s === "auto") return "auto"
    return Number(s) || "auto"
  })
  const [levelName, setLevelName] = useState("")
  const [stage, setStage] = useState({ w: 0, h: 0 })
  const [vp, setVp] = useState(DESKTOP_VIEWPORT)
  const [latency, setLatency] = useState<number | null>(null)
  const [bw, setBw] = useState(0)
  const [fps, setFps] = useState(0)
  const [recording, setRecording] = useState(false)
  const [recordingElapsedMs, setRecordingElapsedMs] = useState(0)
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
  useEffect(() => {
    tabsRef.current = tabs
  }, [tabs])

  const markBrowserDormant = () => {
    browserDormantRef.current = true
    pollStoppedRef.current = true
    setBrowserDormant(true)
    setPollStopped(true)
    setConnected(false)
    setHealthMsg("")
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current)
  }

  const markBrowserUnavailable = (message: string) => {
    // 只停 /tabs 轮询。WS 启动重连有自己的 8 次退避，browserd 晚几秒起来
    // 时还要靠那条路径连上；这里清 reconnectTimer 会把还在起的镜像掐死。
    pollStoppedRef.current = true
    setPollStopped(true)
    setHealthMsg(message || "浏览器暂时连不上")
  }

  const reconnectBrowser = () => {
    browserDormantRef.current = false
    pollStoppedRef.current = false
    pollFailuresRef.current = 0
    reconnectAttemptsRef.current = 0
    setBrowserDormant(false)
    setPollStopped(false)
    setHealthMsg("")
    setReconnectGen((generation) => generation + 1)
  }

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

  const loadTabs = async (): Promise<boolean> => {
    try {
      const r = await browserApi<TabInfo[]>(sessionId, "GET", "/tabs")
      const list = r?.data || []
      setTabs((prev) => mergeTabs(prev, list))
      // 当前观看的标签还在就不动；没了（被关/被回收）则回退到 MRU 里上一个操作过的。
      setTarget((t) => (list.some((x) => x.id === t) ? t : pickFallbackTarget(list)))
      pollFailuresRef.current = 0
      return true
    } catch (error) {
      if (isBrowserDormantError(error)) {
        markBrowserDormant()
        return false
      }
      if (isBrowserUnavailableError(error)) {
        pollFailuresRef.current += 1
        if (pollFailuresRef.current >= BROWSER_POLL_FAIL_LIMIT) {
          markBrowserUnavailable((error as Error).message || "浏览器暂时连不上")
        }
        return false
      }
      // 其它瞬时失败不打扰用户，靠 /health 覆盖层提示
      return false
    }
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: 仅按 sessionId 重建轮询；loadTabs 闭包读最新 state
  useEffect(() => {
    if (browserDormant || pollStopped) return
    let cancelled = false
    let timer = 0 as ReturnType<typeof setTimeout> | 0
    const tick = async () => {
      const ok = await loadTabs()
      if (cancelled || pollStoppedRef.current || browserDormantRef.current) return
      const delay = nextBrowserPollDelayMs(ok ? 0 : pollFailuresRef.current)
      if (delay == null) return
      timer = setTimeout(() => {
        void tick()
      }, delay)
    }
    void tick()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [sessionId, browserDormant, pollStopped])

  const newTab = async () => {
    // 跟 act()/closeTab() 同理：新建标签也是主动操作浏览器，Agent 模式下不能放行。
    if (!followPausedRef.current) {
      toast.info("当前是 Agent 模式，请先点\"手动模式\"再操作浏览器")
      return
    }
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
  // 兜底：只在这个 BrowserMirror 实例真正卸载（换 session，因为有 key 会整个重新
  // 挂载；或所在面板整体关闭）时才撤销当前冻结帧的 blob URL，避免内存泄漏——
  // 中途 reconnect 不走这里，见上面 WS effect 的 cleanup 注释。
  useEffect(() => {
    return () => {
      if (objURLRef.current) URL.revokeObjectURL(objURLRef.current)
    }
  }, [])

  const closeTab = async (id: string) => {
    // 跟 act() 同理：关标签页也是 REST 调用，browserd 会把它标记成"人在操作"，
    // Agent 模式下不能放行，否则关闭按钮就是"空气墙"上的一个洞。
    if (!followPausedRef.current) {
      toast.info("当前是 Agent 模式，请先点\"手动模式\"再关闭标签页")
      return
    }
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

  // 用户手动点标签条切标签：只是换一下面板里显示哪个标签（纯查看），不改变
  // Agent 模式/手动模式——模式只认那个全局按钮，点标签条本身不算接管，不然光是
  // 点标签条切着看一圈，模式就在两种状态间跳来跳去（实测出现过：同一次会话，
  // 面板显示 A 标签时是"Agent 模式"，切到 B 标签时又变成"手动模式"）。
  //
  // Agent 模式下不能带着调 switchTab 里的 /activate：那个端点会把 Chrome 全局
  // 的"前置标签"真的切过去（screencast 连的是具体 target id，不依赖前置状态，
  // 面板照样能正常显示切换后的标签，不需要靠 /activate），有录制在跑时录制画面
  // 跟的正是这个全局前置状态（见 record.go 的 frontSnapshot），单纯点标签条切着
  // 看一圈就可能把录制画面带偏——跟"Agent 模式下点击不会影响页面"这条承诺矛盾。
  // 手动模式下才带 /activate：这时候是人在真的接管、有意切过去操作。
  const onUserTabClick = (id: string) => {
    if (followPausedRef.current) {
      switchTab(id)
    } else {
      setTarget(id)
    }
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

  // 真正的交互事件（点击/拖选/滚轮/复制/粘贴/按键）只在手动模式（人已经显式点按钮
  // 接管）下转发。Agent 模式时画面是只读的"空气墙"：人在上面点/敲都不会真的作用到
  // 页面上，agent 正在操作时不会被意外打断——必须先点"手动模式"按钮才能穿透。
  // 跟 send() 分开：level/quality/emulate/ack/ping/refresh 这类协议/会话消息不受
  // 模式影响，任何时候都要正常收发。
  const sendControl = (o: unknown) => {
    if (!followPausedRef.current) return
    send(o)
  }

  // 工具栏的后退/前进/刷新/主页/地址栏导航都是 REST 调用（不经过 sendControl 那条
  // WS 路径），browserd 那边会把它们标记成"人在操作这个标签"（human_control.go）。
  // Agent 模式承诺"点击不会作用到页面上、不会打断 agent"，这几个按钮同样要守住这条
  // 承诺，不能只挡画面里的点击——不然按钮本身就是那堵"空气墙"上的一个洞。
  const act = async (suffix: string, body?: unknown) => {
    if (!target) return
    if (!followPausedRef.current) {
      toast.info("当前是 Agent 模式，请先点\"手动模式\"再操作浏览器")
      return
    }
    try {
      await browserApi(sessionId, "POST", `/tabs/${target}/${suffix}`, body)
      send({ type: "refresh" })
    } catch (e) {
      toast.error((e as Error).message)
    }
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
    }
    ws.onclose = () => {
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
      // 指数退避重连（1s/2s/4s/8s/封顶10s），最多试 8 次——面板允许在 browserd
      // 还没就绪时就挂载（RightPanel 对 503 也放行显示标签），第一次连接常常直接
      // 失败；browserd 起来通常在数秒内，不重连的话面板会一直卡在断开状态，
      // 用户得自己切走再切回来才能重新触发 effect。
      // /tabs 轮询有自己的失败计数，这里不要共用：启动期 /health 和 /tabs
      // 各打一枪就会把限额打满，把还在起的 browserd 误判成永久失败。
      if (!browserDormantRef.current && reconnectAttemptsRef.current < 8) {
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
        toast.error(msg.msg)
        return
      }
      if (msg.type === "pong") {
        setLatency(Math.round(performance.now() - msg.t))
        setRecording(Boolean(msg.recording))
        setRecordingElapsedMs(msg.recording ? Number(msg.elapsed_ms) || 0 : 0)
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
  }, [sessionId, target, reconnectGen, browserDormant])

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
    sendControl({ type: "mouse", sub: "up", x: pt.x, y: pt.y, button: "left", buttons: 0, modifiers: mods(e) })
    const d = dragRef.current
    if (d.active && d.moved) sendControl({ type: "select", x1: d.x, y1: d.y, x2: pt.x, y2: pt.y })
    d.active = false
  }
  const onMouse = (sub: string) => (e: React.MouseEvent) => {
    e.preventDefault()
    if (sub === "up") {
      finishMouseUp(e)
      return
    }
    if (!followPausedRef.current) return // Agent 模式下画面只读，点击不转发也不接管
    const pt = mapXY(e)
    const st = stageRef.current
    if (st) {
      const r = st.getBoundingClientRect()
      setImePos({ x: e.clientX - r.left, y: e.clientY - r.top })
    }
    imeRef.current?.focus({ preventScroll: true })
    addRipple(e)
    dragRef.current = { x: pt.x, y: pt.y, active: true, moved: false }
    sendControl({ type: "mouse", sub, x: pt.x, y: pt.y, button: "left", buttons: 1, modifiers: mods(e) })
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
    if (!followPausedRef.current) return // Agent 模式下画面只读，移动鼠标不转发
    const now = performance.now()
    if (now - lastMoveRef.current < 45) return
    lastMoveRef.current = now
    const pt = mapXY(e)
    sendControl({ type: "mouse", sub: "move", x: pt.x, y: pt.y, buttons: e.buttons, modifiers: mods(e) })
    const d = dragRef.current
    if (d.active && e.buttons & 1 && Math.abs(pt.x - d.x) + Math.abs(pt.y - d.y) > 3) {
      d.moved = true
      sendControl({ type: "select", x1: d.x, y1: d.y, x2: pt.x, y2: pt.y })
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
        sendControl({ type: "wheel", x: w.x, y: w.y, deltaX: w.dx, deltaY: w.dy, modifiers: w.m })
        w.dx = 0
        w.dy = 0
        w.timer = 0
      }, 40)
    }
  }
  const onWheel = (e: React.WheelEvent) => {
    if (!followPausedRef.current) return // Agent 模式下画面只读，滚轮不转发
    const { x, y } = mapXY(e as unknown as React.MouseEvent)
    queueWheel(x, y, e.deltaX, e.deltaY, mods(e))
  }
  const copySelection = () => sendControl({ type: "copy" })
  const pasteFromClipboard = () => {
    const p = navigator.clipboard?.readText?.()
    if (!p) {
      sendControl({ type: "paste" })
      return
    }
    p.then(
      (text) => sendControl(text ? { type: "paste", text } : { type: "paste" }),
      () => sendControl({ type: "paste" }),
    )
  }
  // 组合结束（或非组合的文本插入，如 macOS 长按选音标）后，把 textarea 里攒出的整段
  // 文本一次发往远端。组合中的退格/选词等按键都由输入法在本地消费，不会到这里。
  const flushIme = () => {
    const ta = imeRef.current
    if (!ta || !ta.value) return
    sendControl({ type: "key", sub: "char", text: ta.value })
    ta.value = ""
  }
  const onKey = (e: React.KeyboardEvent) => {
    if (!followPausedRef.current) return // Agent 模式下画面只读，敲键不转发也不接管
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
      sendControl({ type: "key", sub: "char", text: e.key })
      return
    }
    sendControl({ type: "key", sub: "down", key: e.key, modifiers: mods(e) })
    sendControl({ type: "key", sub: "up", key: e.key, modifiers: mods(e) })
  }

  // flexShrink:0 + whiteSpace:nowrap 兜底：这些按钮是地址栏 flex 行里的子项，
  // 容器被拖窄时默认会被压缩，中文标签又没有词边界，压到临界宽度就逐字换行
  // （曾经在这发生过，参见画质选择器改造前的版本）。
  const toolBtn: React.CSSProperties = {
    height: 26,
    padding: "0 8px",
    fontSize: 12,
    borderRadius: 6,
    border: "1px solid var(--border, #3d444d)",
    background: "transparent",
    color: "var(--muted-foreground, #9aa4ae)",
    cursor: "pointer",
    flexShrink: 0,
    whiteSpace: "nowrap",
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
        {/* 标签直接平铺，横向滚动兜住溢出。之前折叠成「浏览器 · N 个页面」再点开下拉，
            要多一次点击才看得到自己开了哪些页面，和真实浏览器的心智也对不上。 */}
        <div style={{ display: "flex", alignItems: "center", gap: 4, flex: 1, minWidth: 0, overflowX: "auto" }}>
          {tabs.map((tab) => (
            <div
              key={tab.id}
              // biome-ignore lint/a11y/useSemanticElements: 标签内含独立的关闭 button，不能整体用 button（button 不可嵌套）
              role="button"
              tabIndex={0}
              onClick={() => onUserTabClick(tab.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") onUserTabClick(tab.id)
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
            aria-label="新建标签页"
            style={{ ...toolBtn, flex: "0 0 auto", width: 28, height: 28, padding: 0, fontSize: 15 }}
          >
            +
          </button>
        </div>
        {/* 长期存在的模式切换按钮：Agent 模式(agent 正操作，面板跟着走) / 手动模式
            (用户已接管，面板不再被 agent 拽走)。两个模式都常驻显示，不是只在暂停时
            才冒出来——用户需要随时看清当前是谁在开、想切回 agent 时随时能点。 */}
        <button
          type="button"
          onClick={() => (followPaused ? resumeFollow() : pauseFollow())}
          title={
            followPaused
              ? "手动模式：你正在接管，面板不会被 agent 的标签切换拽走。点此切回 Agent 模式。"
              : "Agent 模式：画面只读，点击/打字不会作用到页面上，agent 操作不会被打断。点此切到手动模式才能接管操作。"
          }
          style={{
            ...toolBtn,
            flex: "0 0 auto",
            display: "inline-flex",
            alignItems: "center",
            gap: 5,
            whiteSpace: "nowrap",
            height: 26,
            padding: "0 10px",
            fontWeight: 500,
            border: "1px solid hsl(var(--border))",
            ...(followPaused
              ? {}
              : {
                  background: "hsl(var(--muted))",
                  color: "hsl(var(--foreground))",
                  border: "1px solid hsl(var(--swf-border-strong))",
                }),
          }}
        >
          {followPaused ? <Hand size={13} /> : <Bot size={13} />}
          {followPaused ? "手动模式" : "Agent 模式"}
        </button>
      </div>
      {/* 地址栏：连接状态 + 画质档位合并成一个常驻触发器，点开弹出面板才展示四档
          选项和统计数字——四档横排本身不再挤在这条行里，容器被拖窄也不会再把
          中文标签压到逐字换行（原来的画质四连按钮 + 独立统计行就是被这样挤爆的）。 */}
      <div
        className="browser-mirror-address-row"
        style={{
          display: "flex",
          alignItems: "center",
          gap: 4,
          padding: "6px 8px",
          flex: "0 0 auto",
          // 各按钮已经 flexShrink:0 不再被压变形，但真拖到极窄时行内容总宽度还是会
          // 超出面板——横向滚动兜底，不然超出部分会被外层直接裁掉、看不见也点不到。
          overflowX: "auto",
        }}
      >
        <button
          type="button"
          onClick={() => act("back")}
          title="后退"
          className="browser-mirror-tool-btn"
          style={toolBtn}
        >
          ←
        </button>
        <button
          type="button"
          onClick={() => act("forward")}
          title="前进"
          className="browser-mirror-tool-btn"
          style={toolBtn}
        >
          →
        </button>
        <button
          type="button"
          onClick={() => act("reload")}
          title="刷新"
          className="browser-mirror-tool-btn"
          style={toolBtn}
        >
          ⟳
        </button>
        <button
          type="button"
          onClick={() => act("navigate", { url: "home" })}
          title="回到导航起始页"
          className="browser-mirror-tool-btn"
          style={{ ...toolBtn, display: "inline-flex", alignItems: "center", justifyContent: "center" }}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" width={14} height={14} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" style={{ display: "block" }}>
            <path d="M3 11.5 L12 4 L21 11.5" />
            <path d="M5.5 10 V19.5 H18.5 V10" />
          </svg>
        </button>
        <Popover>
          <PopoverTrigger asChild>
            <button
              type="button"
              title="连接状态与画质"
              className="browser-mirror-tool-btn"
              style={{ ...toolBtn, display: "inline-flex", alignItems: "center", gap: 4 }}
            >
              {/* 连上是预期状态，不带信息量，不占位置；只有断开才出现——正常时不用
                  一直提醒"你连着呢"，只在异常时才需要显式提示。 */}
              {connected ? null : (
                <>
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                      color: "hsl(var(--swf-danger))",
                    }}
                  >
                    <span style={{ width: 6, height: 6, borderRadius: "50%", background: "currentColor" }} />
                    未连接
                  </span>
                  <span style={{ opacity: 0.5 }}>·</span>
                </>
              )}
              <span>{QUALITY_OPTS.find((o) => o.value === quality)?.label ?? "自适应"}</span>
              <ChevronDown size={12} />
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-64">
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                fontSize: 12,
                whiteSpace: "nowrap",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {/* 和触发器同一条原则：连上是预期状态不占位置，只有断开才出现。
                  统计数字用 marginLeft:auto 自己贴右——不靠 justify-content:space-between，
                  不然左边这个状态提示一隐藏，右边就跟着从右对齐掉回左对齐。 */}
              {connected ? null : (
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    color: "hsl(var(--swf-danger))",
                  }}
                >
                  <span style={{ width: 6, height: 6, borderRadius: "50%", background: "currentColor" }} />
                  未连接
                </span>
              )}
              <span style={{ color: "hsl(var(--muted-foreground))", marginLeft: "auto" }}>
                <ConnStats latency={latency} bw={bw} fps={fps} />
              </span>
            </div>
            {quality === "auto" && levelName ? (
              <div style={{ fontSize: 11, color: "hsl(var(--muted-foreground))" }}>
                自适应当前实际画质：{levelName}
              </div>
            ) : null}
            <div style={{ display: "flex", gap: 4 }}>
              {QUALITY_OPTS.map((o) => {
                const on = quality === o.value
                return (
                  <button
                    type="button"
                    key={String(o.value)}
                    onClick={() => changeQuality(o.value)}
                    style={{
                      flex: 1,
                      height: 28,
                      fontSize: 12,
                      borderRadius: 6,
                      whiteSpace: "nowrap",
                      cursor: "pointer",
                      // 选中态用描边凸起而不是实心：规范要求一屏之内实心深色块最多一个，
                      // 那一个已经给了「发布到应用市场」（挪进 popover 也不例外）。
                      border: on ? "1px solid hsl(var(--swf-border-strong))" : "1px solid transparent",
                      background: on ? "hsl(var(--card))" : "transparent",
                      color: on ? "hsl(var(--foreground))" : "hsl(var(--muted-foreground))",
                      fontWeight: on ? 600 : 400,
                    }}
                  >
                    {o.label}
                  </button>
                )
              })}
            </div>
          </PopoverContent>
        </Popover>
        {recording ? (
          <output
            title="智能体正在录制当前浏览器操作"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 5,
              flexShrink: 0,
              whiteSpace: "nowrap",
              color: "hsl(var(--swf-danger))",
              fontSize: 12,
              fontVariantNumeric: "tabular-nums",
            }}
          >
            <span
              aria-hidden="true"
              style={{ width: 7, height: 7, borderRadius: "50%", background: "currentColor" }}
            />
            正在录屏 {fmtRecordingTime(recordingElapsedMs)}
          </output>
        ) : null}
        <input
          placeholder="输入网址后回车，如 http://localhost:5173"
          value={url}
          style={{
            // 不设 maxWidth：让输入框吃掉行内剩余空间，「前往」才能贴住面板右边界
            // （marginLeft:auto 会在宽面板上拉出巨大空隙，不设上限则输入框自己撑满，
            // 「前往」紧跟在后面，天然贴右）。背景用专门的 --input token（比地址栏
            // 背景更深一档），不然和周围一样透明，看不出这是个能点进去输入的框。
            flex: "1 1 260px",
            minWidth: 110,
            height: 26,
            padding: "0 8px",
            fontSize: 12,
            borderRadius: 6,
            border: "1px solid var(--border, #3d444d)",
            background: "hsl(var(--input))",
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
        <button
          type="button"
          onClick={navigate}
          title="前往"
          aria-label="前往"
          className="browser-mirror-tool-btn"
          style={{ ...toolBtn, display: "inline-flex", alignItems: "center", justifyContent: "center" }}
        >
          <ArrowRight size={14} />
        </button>
      </div>
      <style>{`
        .bv-ripple{position:absolute;width:14px;height:14px;margin:-7px 0 0 -7px;border-radius:50%;
          border:2px solid #58a6ff;pointer-events:none;animation:bvRip .45s ease-out forwards;}
        @keyframes bvRip{from{transform:scale(.3);opacity:.9}to{transform:scale(2.6);opacity:0}}
        /* toolBtn 是内联样式设的 background/color，普通 class 选择器覆盖不动它——
           hover 态改用 !important，和 app.css 里 .factory-mobile-panel 的覆盖手法一致。
           没有这个，「前往」这类图标按钮鼠标移上去毫无反应，看不出是能点的。 */
        .browser-mirror-tool-btn:hover{background:hsl(var(--muted)) !important;color:hsl(var(--foreground)) !important;}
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
            width: Math.min(stage.w, (stage.h * vp.w) / vp.h),
            height: Math.min(stage.h, (stage.w * vp.h) / vp.w),
            objectFit: "contain",
            transform: "translate(-50%, -50%)",
            // 还没收到过第一帧时 src 是空的，裸 <img> 会露出浏览器自己的"图片裂开"占位图标
            // （光有 alt 文字撑不住）；先藏起来，只让下面的加载态展示，第一帧一到就正常显形。
            visibility: hasFrame ? "visible" : "hidden",
          }}
        />
        {/* 这个面板实例还没收到过任何一帧时才显示——收到第一帧之后哪怕重连也保持
            冻结上一帧，不会再露出这个加载态 */}
        {!hasFrame && !browserDormant && !pollStopped ? (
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
        {browserDormant ? (
          <div
            style={{
              position: "absolute",
              inset: 0,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 10,
              padding: 24,
              background: "rgba(0,0,0,.72)",
              color: "#d8dee9",
              fontSize: 13,
              textAlign: "center",
            }}
          >
            <strong style={{ fontSize: 14 }}>浏览器已休眠</strong>
            <span>长时间未使用的浏览器已自动关闭。智能体再次使用后，可以重新连接。</span>
            <button
              type="button"
              onClick={reconnectBrowser}
              style={{ ...toolBtn, borderColor: "#6e7681", color: "#f0f3f6" }}
            >
              重新连接
            </button>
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
        {!browserDormant && !connected && healthMsg && (
          <div
            style={{
              position: "absolute",
              inset: 0,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: 24,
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
              {pollStopped ? (
                <div style={{ marginTop: 10 }}>
                  <button
                    type="button"
                    onClick={reconnectBrowser}
                    style={{ ...toolBtn, borderColor: "#6e7681", color: "#f0f3f6" }}
                  >
                    重新连接
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
