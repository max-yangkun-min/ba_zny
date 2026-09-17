import { useCallback, useEffect, useRef, useState } from "react"

const REVEAL_INITIAL_CPS = 18
const REVEAL_MIN_CPS = 6
const REVEAL_MAX_CPS = 240
/**
 * 稳态显示速度只按估算到达速度的这个比例播放，天然留一点没追上的缓冲——
 * 不能用"固定预留 N 个字符不显示"这种做法：内容总共没几个字时，预留的字符数
 * 可能比全部内容还多，会导致显示卡在原地直到追平那一刻才突然贴平一大段，
 * 正好是要避免的"结尾一大段"问题本身。按比例播放没有这个下限问题——内容
 * 越短，追平所需时间也越短，不会卡住。
 */
const REVEAL_DISPLAY_RATIO = 0.82
/** 到达速度的指数滑动平均系数，越大越跟手、越小越平滑。 */
const REVEAL_EMA_ALPHA = 0.25
/**
 * 估算到达速度时，两次真正到达之间的间隔封顶用这个值，不用真实间隔。
 *
 * 一轮回复中途可能出现跟"打字速度"无关的真实静默（工具调用、纯 reasoning
 * 没有正文输出、网络重连等），静默之后经常是一次性把攒下来的一大段内容
 * 全部推来。如果直接拿"距上次到达过了多少毫秒"当分母，静默越久、算出来的
 * 速度越接近 0，会把整体 EMA 拖到 REVEAL_MIN_CPS 这个地板——静默恰好发生
 * 在回复接近结尾时，这一段本来已经完整到达的内容，反而要按"每秒几个字"的
 * 最低速度播完，观感是"生成明明已经结束，气泡却还要再吐好几分钟"。
 *
 * 真实持续生成时相邻到达间隔在这个值以内（服务端大约 200ms 推一次），封顶
 * 只影响"这段时间根本没有在产出正文"的异常静默，不影响正常匀速流式的估算。
 */
const REVEAL_MAX_ARRIVAL_GAP_MS = 1000
/**
 * 积压内容（还没显示、但已经到达）超过一点点之后，追平速度不能再被
 * `REVEAL_MAX_CPS` 这个固定上限锁死。`REVEAL_MAX_CPS=240` 是给"正常
 * 逐字到达"这种场景设计的平滑上限，对一次性到达一大段已知内容（工具
 * 调用/长时间静默后的大段收尾）完全不适用——按固定上限播，积压几万字
 * 时光追平就要几分钟，而这些内容其实已经完整到达、没有必要按打字速度
 * 播放。这里让"这一帧该往前推进多少"额外叠加一个随积压量增长的下限：
 * 按这个时间常数（毫秒）做指数衰减，积压量不管多大，都会在大约
 * 4-5 倍这个时间常数内追平到可忽略的程度——同时積压很小（正常匀速
 * 流式的那种小抖动）时这个下限本来就远小于按估算速度算出来的推进量，
 * 不会影响平时的平滑观感。 */
const REVEAL_CATCHUP_TIME_CONSTANT_MS = 400

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** JS 字符串按 UTF-16 code unit 计数/切片——多数 emoji 之类的字符是一对
 * 高/低代理项拼成的，`advance` 按字符数推进时可能刚好落在这一对中间，
 * `.slice()` 切出来的末尾就是一个孤立的高代理项，浏览器只能显示成一个
 * 破损的替换字符，下一帧凑齐了才恢复正常——这一帧的显示不能停在这种
 * 半个字符的位置，宁可少显示一个字符，等下一帧把这一对代理项一起放出来。 */
function clampToCodeUnitBoundary(text: string, length: number): number {
  if (length > 0 && length < text.length) {
    const codeUnit = text.charCodeAt(length - 1)
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) return length - 1
  }
  return length
}

/** 浏览器用 rAF，SSR/测试环境降级到定时器。 */
function scheduleAnimationFrame(callback: (ts: number) => void): () => void {
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    const handle = window.requestAnimationFrame(callback)
    return () => window.cancelAnimationFrame(handle)
  }
  const handle = globalThis.setTimeout(() => callback(Date.now()), 33)
  return () => globalThis.clearTimeout(handle)
}

export interface UseTypewriterRevealResult {
  /** 当前应该渲染的文字——被截断到"已显示长度"，不是目标全文。 */
  displayedText: string
  /** 缓冲池是否还没追平目标全文；跟 isStreaming 做 || 判断输入框状态用。 */
  isRevealing: boolean
  /**
   * 立即把 displayedText 设成当前目标全文、取消播放循环——用户主动点了
   * 停止，或者这一路因为中断/出错结束时调用。到达的内容不能丢，只是不再
   * 需要"看起来在打字"这个动画效果。
   */
  flushNow: () => void
}

interface RevealState {
  resetKey: string | null
  displayedText: string
  revealedLen: number
  isRevealing: boolean
}

function initialRevealState(targetText: string, isLive: boolean, resetKey: string | null): RevealState {
  const revealedLen = isLive ? 0 : targetText.length
  return {
    resetKey,
    displayedText: targetText.slice(0, revealedLen),
    revealedLen,
    isRevealing: false,
  }
}

/**
 * 打字机式显示节流：服务端到达速率天然不均匀（一次推 5 个字、一次推 20
 * 个字），直接原样渲染会显得忽快忽慢。按估算到达速度、留一个很小的固定
 * 滞后量匀速播放 targetText。
 *
 * 纯渲染层的本地播放状态，不触碰 AgentSession/chat-store 的任何内部状态——
 * 调用方从各自现有的、没有改动过的数据里取 targetText，这里只负责"这一帧
 * 该显示到第几个字"。
 *
 * @param targetText 当前已到达的完整（未截断）文本。
 * @param isLive 是否是真正的实时直播（不是历史加载 / rewind / replay）——
 *   非直播场景永远整段直接显示，这是"流式与历史必须产生相同结果"这条硬
 *   规则唯一允许的例外，只在真正的实时直播里生效。
 * @param resetKey 标识"这是哪一段正在增长的内容"（比如 turn_id 或者
 *   `${turnId}:${blockIndex}`）——变化时说明换了一段全新的内容（比如上一个
 *   block 已经交付完、轮到下一个 block 在长，或者切到了新的一轮），播放
 *   状态要重新从头开始，不能带着上一段的进度继续，否则会出现"从上一段的
 *   长度往下掉"这种回退闪烁。
 */
export function useTypewriterReveal(
  targetText: string,
  isLive: boolean,
  resetKey: string | null,
): UseTypewriterRevealResult {
  const [state, setState] = useState<RevealState>(() => initialRevealState(targetText, isLive, resetKey))

  const targetTextRef = useRef(targetText)
  targetTextRef.current = targetText
  const revealedLenRef = useRef(state.revealedLen)
  const priorTargetLenRef = useRef(targetText.length)
  const emaCpsRef = useRef(REVEAL_INITIAL_CPS)
  const lastTickTsRef = useRef<number | null>(null)
  /** 上一次目标全文真正变长的时间戳——估算到达速度要用这个做分母，不能用
   * rAF 帧间隔（lastTickTsRef）：服务端大约 200ms 才推一次，rAF 却是每
   * ~16ms 跑一次，绝大多数帧里内容根本没变，只有推送到达的那一帧 arrived
   * 才会突然跳几个字。如果拿"距上一帧 16ms"去除这几个字，算出来的瞬时
   * 速度会被夸大十几倍，直接把显示速度推到能几十毫秒播完这一批的程度，
   * 播完之后只能空等下一批 200ms 后才到——外面套了动画的皮，节奏本质上
   * 还是服务端那个"一坨一坨"，仍然会显得忽快忽慢。 */
  const lastArrivalTsRef = useRef<number | null>(null)
  const cancelRef = useRef<(() => void) | null>(null)

  const stopTicking = useCallback(() => {
    cancelRef.current?.()
    cancelRef.current = null
  }, [])

  const flushNow = useCallback(() => {
    stopTicking()
    revealedLenRef.current = targetTextRef.current.length
    priorTargetLenRef.current = targetTextRef.current.length
    setState((s) => ({ ...s, displayedText: targetTextRef.current, revealedLen: revealedLenRef.current, isRevealing: false }))
  }, [stopTicking])

  // 下面这几种情况需要立即（不等下一帧）生效：换了一段全新内容、非直播、
  // 或者这段内容还没显示过任何一个字。用 React 官方推荐的"渲染期间调整
  // state"模式而不是放进 useEffect——effect 要等这次渲染提交、下一个宏
  // 任务才跑，会让新内容先上屏成空白，下一帧才补上，出现一闪。渲染期间
  // 调用 setState 时 React 会在提交前用新值重新渲染，不会有这一闪。
  if (state.resetKey !== resetKey) {
    const next = initialRevealState(targetText, isLive, resetKey)
    revealedLenRef.current = next.revealedLen
    priorTargetLenRef.current = targetText.length
    emaCpsRef.current = REVEAL_INITIAL_CPS
    lastTickTsRef.current = null
    lastArrivalTsRef.current = null
    stopTicking()
    setState(next)
  } else if (!isLive) {
    if (state.revealedLen !== targetText.length || state.displayedText !== targetText) {
      revealedLenRef.current = targetText.length
      priorTargetLenRef.current = targetText.length
      stopTicking()
      setState((s) => ({ ...s, displayedText: targetText, revealedLen: targetText.length, isRevealing: false }))
    }
  } else if (state.revealedLen === 0 && targetText.length > 0) {
    // 还没显示过这段内容的任何一个字——不管是真正的第一条 delta，还是好几条
    // delta 因为渲染批处理挤在了一起、第一次被看到时就已经是好几个字，都
    // 直接整段显示。没有更早的到达时刻可以拿来估算速度，硬憋着不显示只会
    // 让首字延迟变差，起不到"平滑"的作用。真正需要拉开显示节奏的是这段
    // 内容之后继续增长的部分。
    revealedLenRef.current = targetText.length
    priorTargetLenRef.current = targetText.length
    setState((s) => ({ ...s, displayedText: targetText, revealedLen: targetText.length, isRevealing: false }))
  }

  // 真正的匀速追赶：目标全文继续增长、且已经显示过至少一个字——这部分本来
  // 就是异步、跨帧的动画，放在 effect 里没有"渲染期间调整"那种一闪的问题。
  //
  // tick 的实现放进 ref、调度效果不返回取消函数，是为了绕开一个真实复现过
  // 的竞态：这个效果原本以 targetText 作为依赖项，且 cleanup 无条件调用
  // stopTicking。服务端到达间隔一旦比一帧（~16ms）还密——多条 WS delta
  // 挤在相邻的宏任务里各自触发一次 store 更新和重渲染——后一次到达总会
  // 在前一次排的那个 requestAnimationFrame 真正触发之前，被这次 effect
  // 重跑的 cleanup 取消掉再重新排一个。只要到达速率一直快过一帧，这个
  // tick 就永远轮不上执行：displayedText 死死卡住不动，直到某次到达间隔
  // 恰好慢过一帧，才终于跑成一次——这时候 dt 已经攒了好几秒，一次性把
  // 积压内容大段追平，表现正是"卡一下吐好多"。
  //
  // 修法：调度效果只负责"当前没有排队中的 tick、且还有内容没追平时，排一个"，
  // 不再因为 targetText 变化就取消已经排队、还没来得及执行的 tick——那个
  // tick 靠 targetTextRef 读最新内容，不需要被重新调度也能追上。真正的
  // 停止交给下面单独两个只在 isLive 变化/组件卸载时才触发的 effect。
  const tickRef = useRef<((ts: number) => void) | null>(null)
  tickRef.current = (ts: number) => {
    cancelRef.current = null
    const currentTargetLen = targetTextRef.current.length
    const dt = lastTickTsRef.current == null ? 16 : Math.max(1, ts - lastTickTsRef.current)
    const arrived = Math.max(0, currentTargetLen - priorTargetLenRef.current)
    if (arrived > 0) {
      // 分母必须是"距上一次真正到达新内容过了多久"，不能用 dt（距上一次
      // rAF 帧过了多久）——服务端大约 200ms 才推一次，rAF 却是每 ~16ms
      // 跑一次，多数帧 arrived 都是 0，只有推送到达那一帧才会跳好几个字。
      // 首次到达没有更早的时间戳可比，跳过这一次的速度估算，只记录时间戳。
      if (lastArrivalTsRef.current != null) {
        const arrivalDt = Math.min(
          REVEAL_MAX_ARRIVAL_GAP_MS,
          Math.max(1, ts - lastArrivalTsRef.current),
        )
        const instantCps = (arrived / arrivalDt) * 1000
        emaCpsRef.current = emaCpsRef.current + REVEAL_EMA_ALPHA * (instantCps - emaCpsRef.current)
      }
      lastArrivalTsRef.current = ts
    }
    priorTargetLenRef.current = currentTargetLen
    lastTickTsRef.current = ts

    const cps = clamp(emaCpsRef.current, REVEAL_MIN_CPS, REVEAL_MAX_CPS)
    const paced = Math.round((cps * REVEAL_DISPLAY_RATIO * dt) / 1000)
    const backlog = Math.max(0, currentTargetLen - revealedLenRef.current)
    const catchUp = Math.ceil((backlog * dt) / REVEAL_CATCHUP_TIME_CONSTANT_MS)
    const advance = Math.max(1, paced, catchUp)
    revealedLenRef.current = Math.min(currentTargetLen, revealedLenRef.current + advance)
    const revealed = revealedLenRef.current >= currentTargetLen
    setState((s) => ({
      ...s,
      displayedText: targetTextRef.current.slice(
        0,
        clampToCodeUnitBoundary(targetTextRef.current, revealedLenRef.current),
      ),
      revealedLen: revealedLenRef.current,
      isRevealing: !revealed,
    }))

    if (!revealed) {
      cancelRef.current = scheduleAnimationFrame((nextTs) => tickRef.current?.(nextTs))
    }
  }

  useEffect(() => {
    if (!isLive) return
    if (revealedLenRef.current === 0) return // 上面渲染期间那条分支会处理，这里不用重复处理首批内容
    if (revealedLenRef.current >= targetText.length) return
    if (cancelRef.current != null) return // 已经排着一个还没执行的 tick，它自己会读到最新内容，不用重排

    setState((s) => (s.isRevealing ? s : { ...s, isRevealing: true }))
    cancelRef.current = scheduleAnimationFrame((ts) => tickRef.current?.(ts))
  }, [targetText, isLive])

  // isLive 变为 false（切到历史/回放）时立即停止播放循环——跟上面调度效果
  // 分开成单独一个 effect，避免它的 cleanup 被复用去处理 targetText 变化。
  useEffect(() => {
    if (!isLive) stopTicking()
  }, [isLive, stopTicking])

  // 标签页切到后台时，浏览器会暂停/严重限流 requestAnimationFrame——内容其实
  // 还在正常从服务端到达，只是"播放"这个动作被浏览器挂起了，回来一看像是
  // "卡住了"；就算恢复调度，积压的这一大段还是会按限速慢慢播，感觉必须一直
  // 盯着才正常。用户不在看的这段时间里播不播、播多快根本没有观众，没有理由
  // 让它按平时的速度慢慢追——标签页重新可见时直接整段贴平当前已到达内容，
  // 之后到达的新内容再正常进入播放。
  useEffect(() => {
    if (typeof document === "undefined") return
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") flushNow()
    }
    document.addEventListener("visibilitychange", handleVisibilityChange)
    return () => document.removeEventListener("visibilitychange", handleVisibilityChange)
  }, [flushNow])

  // 组件卸载时停止定时器/rAF，不留悬空回调。
  useEffect(() => stopTicking, [stopTicking])

  return { displayedText: state.displayedText, isRevealing: state.isRevealing, flushNow }
}
