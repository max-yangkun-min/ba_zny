import {
  getTextContent,
  isHiddenInternalMessage,
  normalizeMessageContent,
  type ChatMessage,
  type SessionTurnIndexItem,
  type TurnProjection,
} from "@blade-hq/agent-client/internal"
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"

/** 高亮停留时长；到点自动褪掉，不改变滚动位置。 */
const HIGHLIGHT_MS = 1600
/** 高亮用的类名。样式在 agent-react 的 style.css 与内置 Web 的 app.css 各有一份。 */
export const TURN_NAV_HIGHLIGHT_CLASS = "blade-turn-nav-flash"
/**
 * 定位成功后最多等几帧再找目标行（前台约 0.3 秒）。
 *
 * 数据到了不等于行在页面上：React 要先提交，虚拟列表还要重排、把目标行挂出来，
 * 实测要好几帧。等不到就不滚动——滚错比不滚更糟，用户再点一次即可。
 * 用帧数而不是墙钟：后台标签页的 rAF 会被节流，按时间算会在这里停很久。
 */
const MAX_FRAMES_AFTER_LOCATE = 20
const LOCATE_FAILED_MESSAGE = "没能定位到这条发言，请重试。"
/**
 * 定位请求成功了、窗口也已经换成「目标到最新」，只是没能在列表里找到那一行。
 *
 * 这时**不**回滚窗口：换窗口是数据层一次原子提交（内置 Web 的 store / SDK 的
 * `replaceFromHistory`），"行没挂出来"只是渲染侧的问题，为它再回滚等于让用户看两次窗口
 * 跳动；而窗口首条就是目标，向上翻页的游标也在，原消息并没有丢。提示说清楚发生了什么，
 * 重试一次通常就能找到那一行。
 */
const LOCATE_OFFSCREEN_MESSAGE = "已加载到这条发言所在的历史，但没能滚动到它，请重试。"
/** 轨道标题的截断长度，与服务端目录的 `_TURN_PREVIEW_MAX_LEN` 一致。 */
const TURN_TITLE_MAX_LEN = 80

/** 用户要求减少动效时用瞬时定位，别硬推平滑滚动。 */
function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  )
}

// 用执行器形式：rAF 只能给回调，拿不到可用的 resolver 对象；fs 侧的 lib 目标
// 也还没有 Promise.withResolvers。
function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
      resolve()
      return
    }
    window.requestAnimationFrame(() => resolve())
  })
}

/** 高亮定时器句柄：浏览器里是 number、Node 类型下是对象，只用来清掉它。 */
type HighlightTimer = ReturnType<typeof setTimeout>

/**
 * 消息导航的数据源：宿主把"目录从哪来""定位怎么发"接给共享时序。
 *
 * SDK 的 AgentChat 用 `AgentSession.loadTurnIndex` / `locateEntry`；内置 Web 用
 * 自己的 store。没有会话目录的宿主（例如分享页）只传 `locateEntry` 与兜底条目。
 */
/** 刻度轨的一条：稳定 entry id + 标题。内置 Web 的同名类型形状一致。 */
export interface TurnNavItem {
  id: string
  title: string
}

export interface TurnNavigationSource {
  /** 目录来源；不传就不请求目录，导航条目只由 `fallbackItems` 兜底。 */
  loadTurnIndex?: () => Promise<SessionTurnIndexItem[]>
  /** 定位：服务端返回"从这条发言到最新"的窗口并整窗替换。成功返回 true。 */
  locateEntry: (entryId: string) => Promise<boolean>
  /**
   * 取消在途定位。每次新的选择都会先调它每次新的选择都会先调它：用户改点一条**已加载**的发言时不发定位请求，
   * 前一次在途的定位却已经发出去了——不取消的话它晚回来照样换窗口，把用户刚选中的
   * 那一段换掉。
   */
  cancelPendingLocate?: () => void
  /**
   * 目录刷新信号：会话里最新的用户发言变了（新发言、乐观发言被服务端确认）。
   *
   * 只认**最新一条**发言：往上翻页会补进更早的发言，用"窗口里全部发言"当信号的话，
   * 正在进行的定位会被自己触发的刷新作废——翻页成功了却不滚动，要再点一次。
   */
  reloadKey?: number | string | null
  /**
   * timeline 被**外部**整体重写（rewind / checkout / 修复重载）时变化。与 `reloadKey`
   * 的区别是语义：`reloadKey` 变化只是「可能变了」，刷新期间先照旧显示；这里变化一定是
   * 旧目录作废，旧条目必须立刻丢掉——它们的 entry id 可能已经不在 timeline 上了。
   *
   * 必须只由外部改写推进：定位自己换窗口同样会推进"窗口世代"，拿它当信号会把正在进行的
   * 那次定位当场作废（点了没反应，要再点一次）。内置 Web 用 store 的
   * `historyRewriteRevision`，SDK 用会话的 `rewind` 事件。
   */
  rewriteKey?: number | string | null
  /**
   * 目录拿不到时的兜底条目。
   *
   * 分享页的历史本来就是整份加载的：它没有会话目录接口，导航条目直接由已加载的
   * 发言推出来。这只覆盖"整份都在窗口里"的场景，长会话不能拿它代替目录。
   */
  fallbackItems?: TurnNavItem[]
}

/** 共享时序还要知道"怎么在宿主自己的列表里找到那一行"。 */
export interface TurnNavigationOptions extends TurnNavigationSource {
  /** 当前会话；变了就丢弃在途的定位结果、目录和高亮。 */
  sessionId?: string | null
  /** 已加载窗口里该发言的行；不在当前列表里返回 null。 */
  getLoadedEntryElement: (entryId: string) => HTMLElement | null
  /**
   * 这条发言在不在已加载窗口里（哪怕它的行因为虚拟列表还没挂出来）。
   *
   * 没有它就只能拿"DOM 里有没有这一行"当"加载没加载"：长会话里滚出挂载范围的旧发言
   * 会被当成窗口外，白白发一次定位请求（分享页更糟——那里根本没有定位接口）。不传则
   * 退回只看 DOM。
   */
  isEntryLoaded?: (entryId: string) => boolean
  /**
   * 已加载但还没进 DOM 的行（虚拟列表）——让宿主先把目标挂出来，下一帧
   * `getLoadedEntryElement` 就能查到。宿主没有虚拟列表时不用传。
   */
  revealEntry?: (entryId: string) => void
  /**
   * 开始定位前的一次性钩子：宿主在这里放弃自己的滚动控制（新轮置顶动画、
   * 「跟随到底」），否则它们会继续写 `scrollTop`，把视口从目标行上拽走。
   */
  beforeSeek?: (entryId: string) => void
}

/**
 * 目录刷新信号：窗口里**最后一条**用户发言的稳定 id。
 *
 * 与内置 Web 的 `latestUserSpeechEntryId`（message-list-blocks.ts）同一判据、同一
 * 名称，输入不同：那边拿渲染好的消息，这边拿投影轮。两边都只认"最新一条"，因为
 * 往前翻页补进的更早发言不改变目录的结尾，用"窗口里全部发言"当信号会把正在进行的
 * 定位判成过期。
 *
 * AskUserQuestion 的回答在消息列表里也渲染成用户发言，所以带回答标记的轮同样算一条。
 */
export function latestUserSpeechEntryId(turns: TurnProjection[]): string | null {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index]
    if (turn.loop_id !== "root") continue
    if (turn.role === "user") return turn.turn_id
    if (turn.blocks.some((block) => block.type === "ask_user_answer")) return turn.turn_id
  }
  return null
}

/**
 * 从已加载的消息推出轨道条目：给没有目录接口的宿主（分享页、静态会话）兜底。
 *
 * 判据与内置 Web 的 `MessageList` 一致：根循环里渲染成用户发言的消息、排除内部提示，
 * 标题按服务端目录同一口径截断。**不能**拿它代替长会话的目录——窗口里没有更早的发言。
 */
export function turnNavItemsFromMessages(messages: ChatMessage[]): TurnNavItem[] {
  const items: TurnNavItem[] = []
  for (const message of messages) {
    if ((message.loop_name ?? "root") !== "root") continue
    if (message.role !== "user" || !message.entry_id) continue
    if (isHiddenInternalMessage(message)) continue
    const text = getTextContent(normalizeMessageContent(message.content)).trim()
    items.push({
      id: message.entry_id,
      title: text.length > TURN_TITLE_MAX_LEN ? `${text.slice(0, TURN_TITLE_MAX_LEN)}…` : text,
    })
  }
  return items
}

export interface TurnNavigationResult {
  /** 当前会话的用户发言目录。 */
  items: TurnNavItem[]
  /** 正在请求定位的那条发言；请求结束就清空。 */
  loadingEntryId: string | null
  /** 上一条定位失败的提示；点下一条时清空。 */
  error: string | null
  /** 定位失败的那条发言：重试就是再点它一次。 */
  failedEntryId: string | null
  /** 最后一条被定位（或正在定位）的发言，用来给刻度轨选中态。 */
  activeEntryId: string | null
  selectEntry: (entryId: string) => void
}

/**
 * 用户发言的跨页定位：滚动、加载状态、高亮三件事的唯一实现，内置 Web 与 SDK
 * 共用同一份时序。
 *
 * 点已加载的发言：不请求任何东西，直接滚动 + 高亮。点窗口外的发言：发一次定位请求
 * （服务端返回"从它到最新"的窗口），等 React 提交、目标行挂出来再滚动 + 高亮；
 * 请求失败或行始终没出现就报一句可重试的提示，**不动滚动位置**。
 *
 * 会话切换、历史被整体重写、或用户点了下一条时，在途结果一律丢弃。
 */
export function useTurnNavigation({
  sessionId,
  getLoadedEntryElement,
  isEntryLoaded,
  locateEntry,
  cancelPendingLocate,
  loadTurnIndex,
  fallbackItems,
  revealEntry,
  beforeSeek,
  reloadKey,
  rewriteKey,
}: TurnNavigationOptions): TurnNavigationResult {
  // 回调进 ref：宿主不必为了稳定引用包 useCallback。**在提交阶段更新**——渲染期赋值会把一份
  // 可能被丢弃的渲染里的数据源暴露给在途的定位续跑（它可能据此滚动 / 揭示），并发渲染下尤其明显。
  // 更新排在下面那条身份作废之后：换会话那一提交里，作废要先读到**旧**数据源的取消回调。
  const callbacks = useRef({
    getLoadedEntryElement,
    isEntryLoaded,
    locateEntry,
    cancelPendingLocate,
    loadTurnIndex,
    revealEntry,
    beforeSeek,
  })


  const [index, setIndex] = useState<{
    sessionId: string | null
    items: TurnNavItem[]
  }>({ sessionId: null, items: [] })
  const [loadingEntryId, setLoadingEntryId] = useState<string | null>(null)
  const [activeEntryId, setActiveEntryId] = useState<string | null>(null)
  const [failedEntryId, setFailedEntryId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // 定位失败往往意味着目录过期（rewind / checkout 换了分支，这条 entry id 已经不在
  // 当前 timeline 上）。失败后重新拉一次目录，重试才有意义。
  const [indexRefresh, setIndexRefresh] = useState(0)

  // 两条在途结果的请求号：定位与目录各一条流水。任何作废都同时推进两格，
  // 晚到的结果发现自己号旧了就丢弃。
  const seekSeq = useRef(0)
  const indexSeq = useRef(0)
  //: 目录成功加载过的最后一份。刷新失败时留着它继续画轨道——同一 timeline 的目录
  //: 仍然有效，整条轨道消失比多显示一条旧发言更糟。
  const indexRef = useRef<{ sessionId: string | null; items: TurnNavItem[] }>({
    sessionId: null,
    items: [],
  })
  const highlightTimer = useRef<HighlightTimer | undefined>(undefined)
  //: 当前高亮的行。换目标时要主动摘掉它——只取消定时器会把类名永远留在上一行上。
  const highlightedRef = useRef<HTMLElement | null>(null)

  const clearHighlight = useCallback(() => {
    clearTimeout(highlightTimer.current)
    highlightTimer.current = undefined
    highlightedRef.current?.classList.remove(TURN_NAV_HIGHLIGHT_CLASS)
    highlightedRef.current = null
  }, [])

  // 卸载时作废在途结果：不推进号的话，被放弃的定位回来还会去 setState、动滚动。
  // 数据层的那次定位也要一起取消：它占着替换队列，宿主切回这个会话时初始历史得排在它后面。
  useEffect(
    () => () => {
      seekSeq.current += 1
      indexSeq.current += 1
      callbacks.current.cancelPendingLocate?.()
    },
    [],
  )

  // 会话或 timeline 换了：在途结果一律作废，同时让数据层中止那次定位。依赖只用来触发作废，
  // reloadKey 不在这里——它只是「可能变了」，刷新期间先照旧显示。
  // biome-ignore lint/correctness/useExhaustiveDependencies: sessionId / rewriteKey 不是 effect 里读的值，而是"换命了"的信号。
  useLayoutEffect(() => {
    seekSeq.current += 1
    indexSeq.current += 1
    indexRef.current = { sessionId: null, items: [] }
    setIndex({ sessionId: null, items: [] })
    setLoadingEntryId(null)
    setFailedEntryId(null)
    setError(null)
    setActiveEntryId(null)
    clearHighlight()
    callbacks.current.cancelPendingLocate?.()
    return clearHighlight
  }, [sessionId, rewriteKey, clearHighlight])

  useLayoutEffect(() => {
    callbacks.current = {
      getLoadedEntryElement,
      isEntryLoaded,
      locateEntry,
      cancelPendingLocate,
      loadTurnIndex,
      revealEntry,
      beforeSeek,
    }
  })

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey / rewriteKey / indexRefresh 不是 effect 里读的值，而是「目录该重拉了」的信号。
  useEffect(() => {
    const load = callbacks.current.loadTurnIndex
    indexSeq.current += 1
    const seq = indexSeq.current
    // 没有目录来源也要记下会话：轨道条目按会话归属判定（见返回值里的 items），
    // 缺了这一格会让兜底条目在切会话后的那一帧就露出来。
    const owner = sessionId ?? null
    if (!load || sessionId == null) {
      indexRef.current = { sessionId: owner, items: [] }
      setIndex({ sessionId: owner, items: [] })
      return
    }
    // 换了会话就只认本会话那一份；timeline 重写那份已由上面的作废 effect 清掉。
    const keep = indexRef.current.sessionId === sessionId ? indexRef.current.items : []
    setIndex({ sessionId, items: keep })
    load()
      .then((items) => {
        if (seq !== indexSeq.current) return
        // 目录的字段名与刻度轨的视图模型不同：只在这里转一次，宿主拿到的就是
        // 能直接渲染的条目。
        const navItems = items.map((item) => ({ id: item.entryId, title: item.preview }))
        indexRef.current = { sessionId, items: navItems }
        setIndex({ sessionId, items: navItems })
      })
      .catch(() => {
        // 刷新失败保留同一会话已有的一份：同一 timeline 的目录仍然有效，整条轨道
        // 消失比多显示一条旧发言更糟。
        if (seq !== indexSeq.current) return
        setIndex({ sessionId, items: keep })
      })
  }, [sessionId, reloadKey, rewriteKey, indexRefresh])

  const flashEntry = useCallback(
    (element: HTMLElement) => {
      // 先真正摘掉上一行的高亮再换：只取消定时器的话，上一次点的发言会一直亮着。
      clearHighlight()
      element.classList.add(TURN_NAV_HIGHLIGHT_CLASS)
      highlightedRef.current = element
      highlightTimer.current = setTimeout(() => {
        element.classList.remove(TURN_NAV_HIGHLIGHT_CLASS)
        if (highlightedRef.current === element) highlightedRef.current = null
      }, HIGHLIGHT_MS)
      element.scrollIntoView({
        behavior: prefersReducedMotion() ? "auto" : "smooth",
        block: "center",
      })
    },
    [clearHighlight],
  )

  const selectEntry = useCallback(
    (entryId: string) => {
      seekSeq.current += 1
      const seq = seekSeq.current
      setError(null)
      setFailedEntryId(null)
      // 上一次定位的加载态在这里就退掉：它已经被作废，晚到的结果不会再清它。
      setLoadingEntryId(null)
      // 作废要落到数据层：不然前一次在途的定位晚回来照样换窗口。
      callbacks.current.cancelPendingLocate?.()
      setActiveEntryId(entryId)
      // 宿主在这里放弃自己的滚动控制，之后的滚动才不会被"新轮置顶动画 / 跟随到底"抢走。
      callbacks.current.beforeSeek?.(entryId)

      // 目标行已经挂出来了：直接滚动 + 高亮，一次网络请求都不发。
      const loaded = callbacks.current.getLoadedEntryElement(entryId)
      if (loaded) {
        flashEntry(loaded)
        return
      }

      const seek = async () => {
        // 目标在已加载窗口里、只是还没挂出来（虚拟列表的挂载范围）时，让宿主把它挂
        // 出来就行——这类发言本来就不该发定位请求，分享页更没有定位接口可用。
        if (callbacks.current.isEntryLoaded?.(entryId)) {
          for (let frame = 0; frame < MAX_FRAMES_AFTER_LOCATE; frame += 1) {
            callbacks.current.revealEntry?.(entryId)
            await nextFrame()
            if (seq !== seekSeq.current) return
            const element = callbacks.current.getLoadedEntryElement(entryId)
            if (element) {
              flashEntry(element)
              return
            }
          }
          // 已经在窗口里却挂不出来（宿主没实现 revealEntry、或虚拟列表就是没排到它）：
          // 到此为止。**不能**落到定位——"已加载就不发请求"是这个入口的约定，而且分享页这类
          // 没有定位接口的宿主会被推去发一次注定失败的请求，再报一句误导人的定位失败。
          setFailedEntryId(entryId)
          setError(LOCATE_OFFSCREEN_MESSAGE)
          return
        }

        if (seq !== seekSeq.current) return
        setLoadingEntryId(entryId)
        let located = false
        try {
          located = await callbacks.current.locateEntry(entryId)
        } catch {
          // 宿主用 fetch 直接实现这个回调时会 reject：那也是一次定位失败，
          // 不能让它把加载态挂在轨道上、还不能重试。
          located = false
        }
        if (seq !== seekSeq.current) return
        if (!located) {
          setLoadingEntryId(null)
          setFailedEntryId(entryId)
          setError(LOCATE_FAILED_MESSAGE)
          setIndexRefresh((current) => current + 1)
          return
        }
        for (let frame = 0; frame < MAX_FRAMES_AFTER_LOCATE; frame += 1) {
          const element = callbacks.current.getLoadedEntryElement(entryId)
          if (element) {
            setLoadingEntryId(null)
            flashEntry(element)
            return
          }
          // 定位提交后目标行可能还没挂出来：请宿主把它挂出来，下一帧再找。
          callbacks.current.revealEntry?.(entryId)
          await nextFrame()
          if (seq !== seekSeq.current) return
        }
        setLoadingEntryId(null)
        setFailedEntryId(entryId)
        setError(LOCATE_OFFSCREEN_MESSAGE)
        setIndexRefresh((current) => current + 1)
      }
      void seek()
    },
    [flashEntry],
  )

  return {
    // 目录按会话归属：切会话 / timeline 重写后的那一帧（作废 effect 还没跑）不能拿
    // 上一份目录画轨道，否则列出来的是别的会话的发言，点下去还会拿旧 entry id 去定位。
    // 比的是**归一化后**的会话标识：没有 sessionId 的宿主（只给 fallbackItems 的静态接入方）
    // 记进来的也是 null，拿原始 undefined 比会永远不等、兜底条目一个都不显示。
    items:
      index.sessionId === (sessionId ?? null)
        ? index.items.length > 0
          ? index.items
          : (fallbackItems ?? [])
        : [],
    loadingEntryId,
    error,
    failedEntryId,
    activeEntryId,
    selectEntry,
  }
}
