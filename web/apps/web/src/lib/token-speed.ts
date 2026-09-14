/**
 * 流式实时 TPS（tokens/s）估算。
 *
 * 历史统计里的 `decode_tokens_per_second` 只在结算后重算（见
 * `session-stats-api.ts`），流式期间那个数字是冻住的上一轮结果。要在生成
 * 过程中显示当前速度，只能在前端按到达的 delta 自己算。
 *
 * 两条硬约束决定了这里的口径：
 * - **不能按 delta 个数当 token 数。** 后端每个 provider SSE chunk 发一个
 *   `llm:content:delta`（`host/llm/client.py` 的 `on_delta(delta)`），一个
 *   chunk 里可能有多个 token；而且 `turn:events` 批内还会被投影层按 turn
 *   合并。数 delta 会把"块数"当成"token 数"，中文尤其离谱。
 * - **不能逐个 delta 调 /api/tokenize。** 那是每个片段一次网络往返，正好
 *   加在最热的路径上。
 *
 * 所以用本地估算：中文按 ~1.2 token/字，其余按 ~1/4 字符。同一份估算也用于
 * 输入框的字数提示（`estimateTokenCount`），两处共用一个口径。
 */

/** 中文（含扩展 A 区）与日文汉字按 1.2 token/字估算。 */
const CJK_PATTERN = /[\u3400-\u9FFF]/g
/** 滑动窗口默认 1s：够平滑又能跟上速度变化。 */
const DEFAULT_WINDOW_MS = 1_000
/**
 * 没有跨度信息的单批按这个时长计。
 *
 * 服务端一笔一批地 flush，开流初期拿不到"上一批"来算跨度；用一个采样粒度当
 * 占位，让这类批也能计入，同时不至于除出一个离谱的高值。有跨度信息的批按自己
 * 的真实跨度算，不受这个值影响。
 */
const MIN_SPAN_MS = 100

/** 估算一段文本的 token 数。空白不计，中文按字、其余按 4 字符 1 token。 */
export function estimateTokenCount(text: string): number {
  return Math.max(0, Math.round(tokenEquivalentOf(text)))
}

/**
 * 文本的"token 当量"（未取整）。
 *
 * 取整会让结果取决于分片边界：拉丁文按 4 字符 1 token 折算，两个字符是 0.5，
 * 逐批取整时 4 批各 2 字符和 8 个字符连起来算出来的数不一样。
 * 需要跨批次累计时用这个，累计完再取整（见 `takeEstimatedTokens`）。
 */
function tokenEquivalentOf(text: string): number {
  const cjkCount = (text.match(CJK_PATTERN) ?? []).length
  const visibleCount = text.replace(/\s/g, "").length
  const otherCount = Math.max(0, visibleCount - cjkCount)
  return cjkCount * 1.2 + otherCount / 4
}

/**
 * 跨批次累计的零头，按调用方给的 key（会话 + 事件类型）分。
 *
 * 存的是**未取整的 token 当量**，不是一个批次的取整结果：只有保留小数部分，
 * 多次小批量的累计才等于"把这批文本连起来估一次"。
 */
const pendingFractions = new Map<string, number>()

/** 单个 key 的零头上限，防止调用方给了异常文本导致无限增长。 */
const MAX_PENDING_FRACTION = 64

/**
 * 把一段文本折算成 token 数，并把不足一个的零头留给下一次。
 *
 * 这是流式期间该用的入口：服务端按周期 flush `turn:events`，一批可能只有
 * 一两个字符，逐批取整会一路得 0，显示出来的速度就取决于 socket 分片而不是
 * 实际文本量。累计后取整可以得到与"整段一次估"一致的结果。
 */
export function takeEstimatedTokens(key: string, text: string): number {
  const pending = pendingFractions.get(key) ?? 0
  const total = pending + tokenEquivalentOf(text)
  const whole = Math.floor(total)
  const remainder = total - whole
  if (remainder > 0) {
    pendingFractions.set(key, Math.min(remainder, MAX_PENDING_FRACTION))
  } else {
    pendingFractions.delete(key)
  }
  return whole
}

/** 清理零头。给 key 就只清它，否则全清（例如会话列表整体重置）。 */
export function clearEstimatedTokens(key?: string): void {
  if (key === undefined) {
    pendingFractions.clear()
    return
  }
  pendingFractions.delete(key)
}

interface TokenEvent {
  time: number
  tokens: number
  /**
   * 这批 token 开始产出的时刻，默认等于 `time`。
   *
   * 服务端是周期性 flush，一批 delta 覆盖的是一段时间；只留到达时刻的话，
   * 分母只能取"距上一批的毫秒数"再被 `MIN_SPAN_MS` 兜底，停顿后的突发批
   * 会被算成 100ms 内吐出全部 token。显式带上起点，采样时就能用真实跨度。
   */
  spanStart: number
}

/**
 * 时间滑动窗口。记录带时间戳的 token 事件，按窗口内总和求速度。
 *
 * 主动 `prune()` 而不是在每次读取时清理：读取方是 1s 一次的采样，
 * 清理也应跟着这个节奏，不在热路径上做遍历。
 */
export class TokenSpeedWindow {
  private events: TokenEvent[] = []
  private readonly windowMs: number

  constructor(windowMs: number = DEFAULT_WINDOW_MS) {
    this.windowMs = windowMs
  }

  record(tokens: number, now: number): void {
    if (tokens <= 0) return
    this.events.push({ time: now, tokens, spanStart: now })
  }

  /**
   * 记一批"从 `spanStart` 到 `now` 之间产出"的 token。
   *
   * `spanStart` 晚于 `now` 或两者相同都退回 `record`：跨度算不出来时不能凭空
   * 造一个，宁可让下限兜底。
   */
  recordSpan(spanStart: number, now: number, tokens: number): void {
    if (tokens <= 0 || !(spanStart < now)) {
      this.record(tokens, now)
      return
    }
    this.events.push({ time: now, tokens, spanStart })
  }

  /**
   * 丢掉整段都落在窗口外的事件，控制内存。
   *
   * 判据用 `spanStart`：一批的产出时间可能横跨窗口边界，那种要留着按交集算；
   * 整段都在窗口外的才算过期。用到达时刻判会把刚记的数量提前丢掉。
   */
  prune(now: number): void {
    const windowStart = now - this.windowMs
    let dropCount = 0
    while (dropCount < this.events.length && this.events[dropCount].time < windowStart) {
      dropCount++
    }
    if (dropCount > 0) this.events = this.events.slice(dropCount)
  }

  /**
   * 窗口内的速度（tok/s）。
   *
   * 口径：**每批的 token 按它的产出时间分摊，只算落在窗口里的那部分**。
   *
   * 早先的写法是"窗口内 token 全额算、分母夹到窗口起点"，两者对不齐：一批
   * 240 token 覆盖 3s 停顿、窗口只有 1s 时，分子保留全部 240、分母只算 1s，
   * 得到 240 tok/s，而真实吞吐是 80。反过来，窗口内 token 全额算也是错的——
   * 那批 token 有一多半产在窗口之外。
   *
   * 所以分子分母都按交集：批的跨度为 `[spanStart, time]`，与窗口的交集时长
   * 才是它落在窗口内的产出时间，token 按这个比例折算。这样：
   * - 稳定流：每批跨度小、都在窗口内，近似全额计入；
   * - 停顿后突发：跨度长，按窗口占比折算，不会虚高；
   * - 多请求之间（工具执行 + 下一轮首 token 等待）：`llm:response:done` 会把
   *   批次基线清掉，那段等待不会被算成解码时间；
   * - 分母不再是"距最早一批的墙钟"，而是各批时间的并集，天然反映真实吞吐。
   *
   * 无效样本（总量、时间都还没攒够）返回 0，调用方不显示读数。
   */
  tokensPerSecond(now: number): number {
    const part = this.weightedTokensAndSpan(now)
    if (part.tokens === 0 || part.span < MIN_SPAN_MS) return 0
    return (1_000 * part.tokens) / part.span
  }

  /**
   * 窗口内的 token 折算量与对应的时间并集，供单窗口与多 loop 聚合共用。
   *
   * 聚合必须是"先把各 loop 的折算量和时间分别加起来再相除"，不能各自求完速度
   * 再取平均：某个 loop 只有几十毫秒数据时它的速度噪声极大，等权平均会把它
   * 的抖动放大到总读数上。
   */
  weightedTokensAndSpan(now: number): { tokens: number; span: number } {
    const windowStart = now - this.windowMs
    let tokens = 0
    let span = 0
    for (const event of this.events) {
      const batchSpan = event.time - event.spanStart
      if (batchSpan <= 0) {
        // 单批（没有"上一批"可比）：它的产出时间无从得知，按一个采样粒度算，
        // 由上限外的 `MIN_SPAN_MS` 闸门兜底。这类批仍要计入——开流初期全是它们。
        if (event.time < windowStart) continue
        tokens += event.tokens
        span += MIN_SPAN_MS
        continue
      }
      const overlapStart = Math.max(event.spanStart, windowStart)
      const overlapEnd = Math.min(event.time, now)
      if (overlapEnd <= overlapStart) continue
      tokens += (event.tokens * (overlapEnd - overlapStart)) / batchSpan
      span += overlapEnd - overlapStart
    }
    return { tokens, span }
  }

  reset(): void {
    this.events = []
  }
}

/**
 * 各会话、各 loop 的实时窗口。
 *
 * 外层按 sessionId、内层按 loop：`llm:stream:reset` 是 loop 作用域的（投影层
 * 会清掉那个 loop 已产出的全部文本），窗口按 loop 分才能在重试时精确丢掉那
 * 部分 token，而不是把整个会话的速度清零——那会连带抹掉 root 与兄弟 loop 的
 * 有效吞吐。读取时把各 loop 合起来，用户看到的仍是一个总速度。
 *
 * 只在内存里；一轮回复结束（`endStream`）全部清掉，避免下一次生成把上一轮的
 * token 也算进窗口——那会让开头几秒显示一个虚高的速度。
 */
const windowsBySession = new Map<string, Map<string, TokenSpeedWindow>>()

/** 取（必要时建）某个会话的 loop → 窗口表。 */
function loopsOf(sessionId: string, create: boolean): Map<string, TokenSpeedWindow> | undefined {
  let loops = windowsBySession.get(sessionId)
  if (!loops && create) {
    loops = new Map()
    windowsBySession.set(sessionId, loops)
  }
  return loops
}

/**
 * 每个 loop 当前这轮零头**从哪一刻开始**到达（也就是下一批 token 的跨度起点）。
 *
 * 用来给下一批算出「这批 token 是哪一段时间里产出的」。服务端是按周期 flush
 * 的，两批之间的到达间隔近似这批 token 的解码耗时；停顿后 provider 攒一大批
 * 一次性送来时，这个间隔就是那段停顿，正好该计入分母。
 *
 * 存**起点**而不是"上一次到达"：一批只有一两个字符时凑不出整 token（拉丁文按
 * 4 字符 1 token 折算），但它承载的文本确实是在那一刻前后产出的。每来一批就把
 * 起点往后推的话，凑整那一批只会摊到紧挨着它的一小段，报出来的速度取决于
 * socket 怎么分片——同样 8 个字符，逐字符送达会比每 4 个字符一批快好几倍。
 */
const lastBatchAt = new Map<string, number>()

/**
 * 记一批刚到达的输出 token（内容 + 思考都算解码输出）。
 *
 * `tokens <= 0` 也要调用：这批没凑够整 token，但文本到达了，零头的起点得跟着
 * 定下来（见 `lastBatchAt`）。只有凑够整 token 才有东西进窗口。
 *
 * 跨度由 `lastBatchAt` 给出的起点与本次到达时刻两端构成，token 挂在这个跨度上
 * （见 `TokenSpeedWindow.recordSpan`）。只按到达时刻算的话，停顿后 provider 攒
 * 够的一大批只会除以 `MIN_SPAN_MS`（100ms），刷出上万 tok/s 的虚高值；带上起点
 * 后跨度自然等于这批 token 覆盖的那段时间：稳定流时是常规分块间隔，停顿后就是
 * 那段停顿。
 *
 * 没有起点可比时（开流、上一轮请求刚结束）退回 `record`，由 `MIN_SPAN_MS`
 * 兜底——那个值会偏小，但"窗口没攒够返回 null"这道闸门已经把开流的头一两百
 * 毫秒挡在外面了。
 */
export function recordStreamTokens(
  sessionId: string,
  loopName: string,
  tokens: number,
  now: number,
): void {
  const batchKey = `${sessionId}\u0001${loopName}`
  if (tokens <= 0) {
    // 起点在路上时不动它：那批更早到达的文本也在这轮零头里，它的时间要算进去。
    if (!lastBatchAt.has(batchKey)) lastBatchAt.set(batchKey, now)
    return
  }
  const loops = loopsOf(sessionId, true)!
  let window = loops.get(loopName)
  if (!window) {
    window = new TokenSpeedWindow()
    loops.set(loopName, window)
  }
  const previous = lastBatchAt.get(batchKey)
  if (previous !== undefined && previous < now) {
    window.recordSpan(previous, now, tokens)
  } else {
    window.record(tokens, now)
  }
  lastBatchAt.set(batchKey, now)
  window.prune(now)
}

/**
 * 读取当前速度（tok/s）；窗口还没攒够（刚开流的一两百毫秒）时返回 null。
 *
 * 一轮结束后窗口已清空，同样返回 null —— 调用方据此回退到历史平均值：
 * 流式值只在生成过程中有意义，结束后留着最后一帧反而和下面的历史数字打架。
 */
export function readLiveTokensPerSecond(sessionId: string, now: number): number | null {
  const loops = loopsOf(sessionId, false)
  if (!loops?.size) return null
  // 各 loop 的 token 合起来算总速度：把每批的折算结果并在一起，而不是先各自
  // 求速度再平均——那样短窗口的 loop 会和小窗口的 loop 等权，偏得离谱。
  let tokens = 0
  let span = 0
  for (const window of loops.values()) {
    const part = window.weightedTokensAndSpan(now)
    tokens += part.tokens
    span += part.span
  }
  if (tokens === 0 || span < MIN_SPAN_MS) return null
  return (1_000 * tokens) / span
}

/**
 * 某一段输出（一次模型请求）的 provider 重试：把这一段整个撤掉。
 *
 * 作用域是**这一段**，不是整个 loop：同一个 loop 上会有多次模型请求，投影层
 * 按 `loop:turn` 建 state，`llm:stream:reset` 只清当前 turn 已产出的文本块。
 * 按 loop 撤的话，一次重试会把该 loop 上一次已完成响应的有效吞吐一起抹掉。
 *
 * 撤的是整段：`state.blocks = []` 丢掉的是这一段已产出的**全部**文本，包括
 * 已经提交成整 token、进了窗口的那部分——只清零头不够。别的段不受影响。
 */
export function resetTurnTokens(sessionId: string, turnKey: string): void {
  loopsOf(sessionId, false)?.delete(turnKey)
  lastBatchAt.delete(`${sessionId}\u0001${turnKey}`)
  clearEstimatedTokensForTurn(sessionId, turnKey)
}

/**
 * 清掉某一段的零头。
 *
 * key 形状是 `${sessionId}\u0001${turnKey}\u0001${type}`（见 event-bridge），
 * 所以按前缀清，不能只清会话级。
 */
export function clearEstimatedTokensForTurn(sessionId: string, turnKey: string): void {
  const prefix = `${sessionId}\u0001${turnKey}\u0001`
  for (const key of pendingFractions.keys()) {
    if (key.startsWith(prefix)) pendingFractions.delete(key)
  }
}

/**
 * 某一段（一次模型请求）结束了：清它的批次起点。
 *
 * 之后是工具执行、然后才是下一段的首 token，中间不会有 delta。起点留着的话，
 * 下一段的第一批 token 会拿上一段最后一批当起点，把这段等待算成解码时间，
 * 显示的速度被压低。只清起点：窗口里已记的 token 是真实产出过的，不清。
 * 别的段不受影响。
 */
export function endLoopResponse(sessionId: string, turnKey: string): void {
  lastBatchAt.delete(`${sessionId}\u0001${turnKey}`)
}

/** 一轮回复结束：丢弃窗口，让下次生成从零开始。 */
export function endStream(sessionId: string): void {
  loopsOf(sessionId, false)?.clear()
  windowsBySession.delete(sessionId)
  // 批次间隔也一起丢：留着的话下一轮第一批会拿"上一轮最后一批"当起点，
  // 把两轮之间的空闲时间算成解码耗时。
  const batchPrefix = `${sessionId}\u0001`
  for (const key of lastBatchAt.keys()) {
    if (key.startsWith(batchPrefix)) lastBatchAt.delete(key)
  }
  // 这一轮的零头也一起丢：留着会被算进下一轮，表现为开跑就凭空多出一点速度。
  // 放在这里而不是各个调用点，是因为"流结束"有好几条路径（终态 turn:events、
  // native 的 chat:end、删会话、reset），漏掉任何一条都会让零头跨轮存活。
  clearEstimatedTokensForSession(sessionId)
}

/**
 * 清掉某个会话所有 key 的零头。
 *
 * key 的形状是 `${sessionId}\u0001${type}`（见 event-bridge），所以要按前缀清，
 * 不能只 `clearEstimatedTokens(sessionId)`。
 */
export function clearEstimatedTokensForSession(sessionId: string): void {
  const prefix = `${sessionId}\u0001`
  for (const key of pendingFractions.keys()) {
    if (key.startsWith(prefix)) pendingFractions.delete(key)
  }
}

