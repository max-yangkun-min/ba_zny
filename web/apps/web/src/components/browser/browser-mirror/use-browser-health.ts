import {
  BROWSER_DORMANT_RECHECK_INTERVAL_MS,
  isBrowserDormantError,
} from "@/components/browser/browser-probe"
import { useEffect, useRef, useState } from "react"
import { browserApi } from "./browser-api"

// 浏览器连接健康状态：已连接/启动失败提示/休眠/轮询停止，以及重连、唤醒和休眠期间的
// 低频自愈探测。
export function useBrowserHealth(sessionId: string) {
  const [connected, setConnected] = useState(false)
  const [healthMsg, setHealthMsg] = useState("")
  const [browserDormant, setBrowserDormant] = useState(false)
  const browserDormantRef = useRef(false)
  const [pollStopped, setPollStopped] = useState(false)
  const pollStoppedRef = useRef(false)
  const pollFailuresRef = useRef(0)
  const [wakePending, setWakePending] = useState(false)
  const [wakeError, setWakeError] = useState("")
  // 面板允许在 browserd 还没就绪（沙盒/browserd 尚未起来，探测拿到 503）时就挂载
  // （RightPanel 对"要不要显示标签"用的是更宽松的判定），第一次连接经常直接失败。
  // reconnectGen 是重试计数器，进 WS effect（useBrowserStream）依赖数组，配合那里的指数退避定时器触发
  // 重连；跟 target/sessionId 变化触发的"有意关闭重连"共用同一个 effect，靠
  // wsRef.current === ws 的守卫天然区分开（有意切换时 wsRef 已经指向新连接）。
  const [reconnectGen, setReconnectGen] = useState(0)
  const reconnectAttemptsRef = useRef(0)
  const reconnectTimerRef = useRef(0 as ReturnType<typeof setTimeout> | 0)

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
    setWakeError("")
    setBrowserDormant(false)
    setPollStopped(false)
    setHealthMsg("")
    setReconnectGen((generation) => generation + 1)
  }

  // 休眠画面"重新连接"按钮专用：休眠是容器被 reaper 停掉+打了休眠标记，本组件
  // 其余请求全是"读端口文件转发"的代理层，从不触碰容器生命周期——不管本地状态
  // 怎么重置、WS 怎么重连，只要后端那个休眠标记还在就一律还是 410。真正会把
  // 容器拉起来的只有智能体下一次沙盒工具调用触发的 warmup（chat 发送/socket
  // connect 两条路径，见 _engine_runtime.py 的 warmup_user_sandbox），用户停在
  // 这个面板上、既没刷新页面也没跟智能体说话时两条都不会触发，"重新连接"点了
  // 也没用。这里先等一次显式唤醒（POST /browser/wake，复用同一套 warmup）完成
  // 再重连——不等的话 WS 第一次重连大概率还是撞上没来得及起来的容器，命中 410
  // 后 onclose 里的健康检查会立刻把状态标回休眠、顺带取消掉退避重试定时器，
  // 跟没点一样。
  const wakeBrowser = async () => {
    setWakePending(true)
    setWakeError("")
    try {
      await browserApi(sessionId, "POST", "/wake")
      // 后端只有在持久容器恢复、browserd 端点可解析且健康检查通过后才返回
      // 204。到这里再重连，避免恢复失败时马上发一条注定得到 410 的 WS。
      reconnectBrowser()
    } catch (error) {
      setWakeError((error as Error).message || "浏览器恢复失败，请稍后重试")
    } finally {
      setWakePending(false)
    }
  }

  // 休眠期间 /tabs 轮询和 WS 重连两个 effect 都按住不跑（避免对着真死掉的浏览器
  // 空转），但这样一来前端就没有任何机制感知"后端其实已经自愈了"——智能体只要
  // 再发起一次工具调用，后端就会重新拉起 browserd 并清掉休眠标记，用户这边却
  // 只能一直卡在休眠画面，得自己点"重新连接"才能发现浏览器早就好了。这里用一个
  // 低频后台探测顶上：休眠期间隔一段时间探一次 /health，探到非 410（不管是 200
  // 还是启动期的 502/503，只要不是"明确仍休眠"）就自动带用户走出休眠状态，
  // 交给下面几个 effect 的正常重连/轮询逻辑接手。
  // reconnectBrowser 每次渲染重建，加进依赖数组只会让 interval 跟着每次渲染重置；
  // 探测触发时读到的是当次渲染最新闭包，不存在过期引用的问题。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 见上面注释，reconnectBrowser 不进依赖数组
  useEffect(() => {
    if (!browserDormant) return
    let cancelled = false
    const probe = async () => {
      try {
        await browserApi(sessionId, "GET", "/health")
        if (!cancelled) reconnectBrowser()
      } catch (error) {
        if (cancelled || isBrowserDormantError(error)) return
        // 非 410 的探测失败（网络抖动、启动期 502/503）不代表已恢复，也不
        // 代表还在休眠——保持现状，下一轮再探，不误判成"已恢复"。
      }
    }
    const timer = setInterval(() => {
      void probe()
    }, BROWSER_DORMANT_RECHECK_INTERVAL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [sessionId, browserDormant])

  return {
    connected,
    setConnected,
    healthMsg,
    setHealthMsg,
    browserDormant,
    browserDormantRef,
    pollStopped,
    setPollStopped,
    pollStoppedRef,
    pollFailuresRef,
    wakePending,
    wakeError,
    reconnectGen,
    setReconnectGen,
    reconnectAttemptsRef,
    reconnectTimerRef,
    markBrowserDormant,
    markBrowserUnavailable,
    reconnectBrowser,
    wakeBrowser,
  }
}

export type BrowserHealth = ReturnType<typeof useBrowserHealth>
