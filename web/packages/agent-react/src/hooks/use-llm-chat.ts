import type { ChatMessage, ToolCallInfo } from "@blade-hq/agent-client"
import { useCallback, useMemo, useRef, useState } from "react"

/** OpenAI 标准的工具声明，原样发给模型服务。 */
export interface ChatCompletionTool {
  type: "function"
  function: {
    name: string
    description?: string
    parameters?: Record<string, unknown>
  }
}

export interface LlmToolCall {
  id: string
  name: string
  /** 模型生成的 JSON 字符串，是不可信输入，用之前自己校验。 */
  arguments: string
}

export interface LlmChatOptions {
  /** OpenAI 兼容根地址，如 `/api/llm`（自己后端的透传路径）或 `http://host:30000/v1`。 */
  baseURL: string
  model: string
  /**
   * 直连模型服务时才需要。默认形态是让 `baseURL` 指向自己的后端，由后端补密钥转发，
   * 浏览器不持有密钥。
   */
  apiKey?: string
  headers?: Record<string, string>
  /** 系统提示词，合成到消息最前面。 */
  system?: string
  /** 每次带上最近多少轮，默认 12。越长越贵，也越容易超上下文。 */
  historyTurns?: number
  temperature?: number
  /** 透传给模型服务的额外字段。 */
  extraBody?: Record<string, unknown>
  tools?: ChatCompletionTool[]
  /** 执行模型请求的工具，返回值会被序列化后回喂给模型。 */
  onToolCall?: (call: LlmToolCall) => Promise<unknown>
  /** 工具最多来回几轮，默认 4，防止模型绕圈烧 token。 */
  maxToolRounds?: number
  fetchImpl?: typeof fetch
}

export interface UseLlmChatResult {
  messages: ChatMessage[]
  isStreaming: boolean
  /** 出错原因；下一次发送会清掉。 */
  error: string | null
  send: (text: string) => Promise<boolean>
  stop: () => void
  reset: () => void
}

interface OpenAiToolCall {
  id: string
  type: "function"
  function: { name: string; arguments: string }
}

type OpenAiMessage =
  | { role: "user" | "assistant"; content: string; tool_calls?: OpenAiToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string }

interface AssistantTiming {
  startedAt: number
  durationMs?: number
  status?: "failed" | "interrupted"
}

const DEFAULT_HISTORY_TURNS = 12
const DEFAULT_MAX_TOOL_ROUNDS = 4

/** 补 id 用的序号。全局递增即可，只要同一段对话里不重复。 */
let syntheticIdSeq = 0

/**
 * 纯 LLM 对话的状态机，协议就是 **OpenAI Chat Completions**——任何兼容实现都能直接接，
 * 不需要为这个组件专门写后端。
 *
 * 工具调用走 OpenAI 标准的多轮流程：模型返回 tool_calls → 调 onToolCall 执行 →
 * 结果作为 role:"tool" 消息回喂 → 再请求一次。
 */
export function useLlmChat(options: LlmChatOptions): UseLlmChatResult {
  const [history, setHistory] = useState<OpenAiMessage[]>([])
  const [streamingText, setStreamingText] = useState<string | null>(null)
  const [streamingCalls, setStreamingCalls] = useState<OpenAiToolCall[]>([])
  const [failedToolIds, setFailedToolIds] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [isStreaming, setIsStreaming] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  const activeStartedAtRef = useRef<number | null>(null)
  const assistantTimingsRef = useRef(new WeakMap<OpenAiMessage, AssistantTiming>())
  // reset 会把对话清空；正在跑的那轮不能事后再往里补消息
  const generationRef = useRef(0)
  // 用 ref 读：send 不该因为消息或配置变化而换引用，否则宿主的 useEffect 会连环重跑
  const historyRef = useRef<OpenAiMessage[]>([])
  const optionsRef = useRef(options)
  optionsRef.current = options
  historyRef.current = history

  const stop = useCallback(() => {
    abortRef.current?.abort()
    abortRef.current = null
  }, [])

  const reset = useCallback(() => {
    generationRef.current += 1
    stop()
    setHistory([])
    setStreamingText(null)
    setStreamingCalls([])
    setFailedToolIds([])
    setError(null)
    setIsStreaming(false)
    activeStartedAtRef.current = null
    assistantTimingsRef.current = new WeakMap()
  }, [stop])

  const send = useCallback(async (text: string): Promise<boolean> => {
    const content = text.trim()
    if (!content || abortRef.current) return false
    const opts = optionsRef.current
    const maxRounds = opts.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS
    const startedAt = Date.now()
    activeStartedAtRef.current = startedAt

    const commit = (message: OpenAiMessage) => {
      historyRef.current = [...historyRef.current, message]
      setHistory(historyRef.current)
    }
    const latestAssistantTiming = { current: null as AssistantTiming | null }
    const commitAssistant = (message: OpenAiMessage) => {
      const timing: AssistantTiming = { startedAt }
      assistantTimingsRef.current.set(message, timing)
      latestAssistantTiming.current = timing
      commit(message)
      return timing
    }
    const finishTiming = (timing: AssistantTiming) => {
      timing.durationMs = Math.max(0, Date.now() - timing.startedAt)
    }

    setError(null)
    setIsStreaming(true)
    setStreamingText("")
    setStreamingCalls([])
    commit({ role: "user", content })
    // 停止时要把已经吐出来的部分留在对话里，所以本地也累一份——state 在闭包里读不到
    let partial = ""

    const controller = new AbortController()
    abortRef.current = controller
    const generation = generationRef.current
    try {
      for (let round = 0; ; round += 1) {
        const result = await streamOnce(opts, historyRef.current, controller.signal, {
          onText: (chunk) => {
            partial += chunk
            setStreamingText((prev) => `${prev ?? ""}${chunk}`)
          },
          onToolCalls: (calls) => setStreamingCalls(calls),
        })

        const assistant: OpenAiMessage = {
          role: "assistant",
          content: result.content,
          ...(result.toolCalls.length ? { tool_calls: result.toolCalls } : {}),
        }
        setStreamingText(null)
        setStreamingCalls([])
        const assistantTiming = commitAssistant(assistant)

        if (!result.toolCalls.length) {
          finishTiming(assistantTiming)
          return true
        }
        // 提交过的 assistant 带着 tool_calls，就必须有对应的 role:"tool" 回复，
        // 否则下一轮请求里是一组没人应答的工具调用，严格的 OpenAI 兼容服务直接 400，
        // 这段对话从此就废了。提前收尾时补上说明，让模型知道没执行。
        // 没执行成功的要标成失败，否则界面给个绿勾，等于骗人说查过了
        const bail = (reason: string) => {
          for (const call of result.toolCalls) {
            commit({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ error: reason }) })
          }
          setFailedToolIds((prev) => [...prev, ...result.toolCalls.map((call) => call.id)])
        }
        if (!opts.onToolCall) {
          bail("这个应用没有提供工具执行入口")
          finishTiming(assistantTiming)
          return true
        }
        if (round >= maxRounds) {
          bail(`工具调用已达上限 ${maxRounds} 轮，没有执行`)
          setError(`工具调用超过 ${maxRounds} 轮仍未给出结论，已停下。`)
          finishTiming(assistantTiming)
          return false
        }

        for (const call of result.toolCalls) {
          let output: string
          try {
            const value = await opts.onToolCall({
              id: call.id,
              name: call.function.name,
              arguments: call.function.arguments,
            })
            output = typeof value === "string" ? value : JSON.stringify(value ?? null)
          } catch (err) {
            // 执行失败也要回喂给模型，让它自己决定换个方式还是告诉用户
            output = JSON.stringify({ error: err instanceof Error ? err.message : String(err) })
            setFailedToolIds((prev) => [...prev, call.id])
          }
          commit({ role: "tool", tool_call_id: call.id, content: output })
        }
        setStreamingText("")
      }
    } catch (err) {
      setStreamingText(null)
      setStreamingCalls([])
      if (controller.signal.aborted) {
        // reset 也走 abort，但它是"把这段对话清空"，不能再往里补消息
        if (generation !== generationRef.current) return false
        // 保留已经看到的内容：清成"（已停止）"等于把用户刚读到的答案抹掉，
        // 下一轮的上下文也跟着丢了
        const timing = commitAssistant({
          role: "assistant",
          content: partial ? `${partial}（已停止）` : "（已停止）",
        })
        timing.status = "interrupted"
        finishTiming(timing)
        return false
      }
      // 和"停止"一样保留已经吐出来的部分：网关在流中途下发 error（限流、上游断连）
      // 时把半屏答案抹掉，用户刚读的内容没了，重试时模型也看不到这段上下文
      if (partial && generation === generationRef.current) {
        const timing = commitAssistant({ role: "assistant", content: partial })
        timing.status = "failed"
        finishTiming(timing)
      } else if (latestAssistantTiming.current) {
        latestAssistantTiming.current.status = "failed"
        finishTiming(latestAssistantTiming.current)
      }
      setError(err instanceof Error && err.message ? err.message : "对话失败，请重试")
      return false
    } finally {
      if (abortRef.current === controller) abortRef.current = null
      activeStartedAtRef.current = null
      setIsStreaming(false)
    }
  }, [])

  const messages = useMemo(
    () =>
      toChatMessages(
        history,
        streamingText,
        streamingCalls,
        failedToolIds,
        assistantTimingsRef.current,
        activeStartedAtRef.current,
      ),
    [history, streamingText, streamingCalls, failedToolIds],
  )

  return { messages, isStreaming, error, send, stop, reset }
}

interface StreamResult {
  content: string
  toolCalls: OpenAiToolCall[]
}

/** 发一次请求并消费流；返回这一轮模型给出的完整内容与工具调用。 */
async function streamOnce(
  options: LlmChatOptions,
  history: OpenAiMessage[],
  signal: AbortSignal,
  handlers: { onText: (chunk: string) => void; onToolCalls: (calls: OpenAiToolCall[]) => void },
): Promise<StreamResult> {
  const {
    baseURL,
    model,
    apiKey,
    headers,
    system,
    historyTurns = DEFAULT_HISTORY_TURNS,
    temperature,
    extraBody,
    tools,
    fetchImpl,
  } = options

  const trimmed = trimHistory(history, historyTurns)
  const payload = {
    model,
    stream: true,
    messages: system ? [{ role: "system", content: system }, ...trimmed] : trimmed,
    ...(tools?.length ? { tools } : {}),
    ...(temperature === undefined ? {} : { temperature }),
    ...extraBody,
  }

  const doFetch = fetchImpl ?? globalThis.fetch
  const url = `${baseURL.replace(/\/$/, "")}/chat/completions`
  let response: Response
  try {
    response = await doFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        ...headers,
      },
      body: JSON.stringify(payload),
      signal,
    })
  } catch (err) {
    if (signal.aborted) throw err
    // 浏览器给的原始信息是 "Failed to fetch"，看不出是哪台服务连不上。
    // 地址填错是最常见的故障，必须把地址显示出来。
    throw new Error(`连不上模型服务 ${url}：${err instanceof Error ? err.message : String(err)}`)
  }
  if (!response.ok) {
    throw new Error(await describeHttpError(response))
  }
  if (!response.body) {
    throw new Error("模型服务没有返回流式响应")
  }

  let content = ""
  const calls: OpenAiToolCall[] = []
  for await (const chunk of readSse(response.body, signal)) {
    if (chunk.error) {
      throw new Error(chunk.error)
    }
    if (chunk.text) {
      content += chunk.text
      handlers.onText(chunk.text)
    }
    if (chunk.toolCallDeltas) {
      for (const delta of chunk.toolCallDeltas) {
        // 工具调用按 index 分片下发：id 与函数名通常只在第一片，参数逐片拼
        const index = delta.index ?? 0
        const existing = calls[index] ?? { id: "", type: "function" as const, function: { name: "", arguments: "" } }
        calls[index] = {
          id: delta.id ?? existing.id,
          type: "function",
          function: {
            name: delta.function?.name ?? existing.function.name,
            arguments: `${existing.function.arguments}${delta.function?.arguments ?? ""}`,
          },
        }
      }
      handlers.onToolCalls(calls.filter(Boolean).map((call) => ({ ...call })))
    }
  }
  const normalized = calls
    .filter(Boolean)
    // 流里会出现只有 arguments、没有函数名的分片；累积后如果仍然没名字，说明它不是
    // 一次真的调用（网关分片的产物）。留着会让宿主的 onToolCall 收到空名字，
    // 只能抛"没有这个函数"，整轮就废了。
    .filter((call) => call.function.name)
    // 有的实现不给 id，补一个，否则回喂时对不上。序号必须跨轮唯一：
    // 每轮都从 call_0 开始的话，工具结果和失败标记会串到上一轮的卡片上。
    .map((call) => {
      if (call.id) return call
      syntheticIdSeq += 1
      return { ...call, id: `call_auto_${syntheticIdSeq}` }
    })
  return { content, toolCalls: normalized }
}

/** 按轮数截断历史，但不能把工具消息与它所属的助手消息切散。 */
function trimHistory(history: OpenAiMessage[], historyTurns: number): OpenAiMessage[] {
  const userIndexes = history.reduce<number[]>((acc, msg, i) => {
    if (msg.role === "user") acc.push(i)
    return acc
  }, [])
  if (userIndexes.length <= historyTurns) return history
  return history.slice(userIndexes[userIndexes.length - historyTurns])
}

async function describeHttpError(response: Response): Promise<string> {
  const raw = await response.text().catch(() => "")
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string } | string; detail?: unknown }
    const message =
      typeof parsed.error === "string"
        ? parsed.error
        : (parsed.error?.message ??
          (typeof parsed.detail === "string" ? parsed.detail : undefined))
    if (message) return `模型服务返回 ${response.status}：${message}`
  } catch {
    // 不是 JSON 就用原文
  }
  const snippet = raw.trim().slice(0, 120)
  return snippet ? `模型服务返回 ${response.status}：${snippet}` : `模型服务返回 ${response.status}`
}

interface StreamChunk {
  text?: string
  toolCallDeltas?: Array<{
    index?: number
    id?: string
    function?: { name?: string; arguments?: string }
  }>
  error?: string
}

/**
 * 读 OpenAI 的流式响应。事件之间用空行分隔，`data: [DONE]` 收尾。
 * 必须按 `\n\n` 缓冲——一个事件可能横跨两个网络分片，这是实测踩过的。
 */
async function* readSse(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<StreamChunk> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      if (done) {
        // 不少兼容网关最后一个 data: 后面不补空行、也不发 [DONE]。不收尾解析的话，
        // 回答的最后一段会静默丢失；丢的要是工具参数的最后一片，宿主拿到的就是
        // 截断的 JSON。
        const tail = parseSse(buffer)
        if (tail && tail !== "done") yield tail
        break
      }
      // SSE 规范允许 CRLF；只认 \n\n 的话，用 CRLF 的服务永远解析不出事件。
      // 归一必须在拼接之后做：网络分片可能正好切在 \r 和 \n 中间，先替换再拼会
      // 留下一个 \n\r\n，边界就再也认不出来了。
      buffer = `${buffer}${decoder.decode(value, { stream: true })}`.replace(/\r\n/g, "\n")
      let boundary = buffer.indexOf("\n\n")
      while (boundary !== -1) {
        const chunk = parseSse(buffer.slice(0, boundary))
        buffer = buffer.slice(boundary + 2)
        if (chunk === "done") return
        if (chunk) yield chunk
        boundary = buffer.indexOf("\n\n")
      }
    }
  } finally {
    reader.cancel().catch(() => {})
  }
}

function parseSse(raw: string): StreamChunk | "done" | null {
  const dataLines: string[] = []
  for (const line of raw.split("\n")) {
    if (line.startsWith("data:")) dataLines.push(line.slice(5).trim())
  }
  if (!dataLines.length) return null
  const data = dataLines.join("\n")
  if (data === "[DONE]") return "done"
  let parsed: {
    choices?: Array<{ delta?: { content?: string; tool_calls?: StreamChunk["toolCallDeltas"] } }>
    error?: { message?: string } | string
  }
  try {
    parsed = JSON.parse(data)
  } catch {
    return null
  }
  if (parsed.error) {
    const message = typeof parsed.error === "string" ? parsed.error : parsed.error.message
    return { error: message || "模型服务返回了错误" }
  }
  const delta = parsed.choices?.[0]?.delta
  if (!delta) return null
  return { text: delta.content, toolCallDeltas: delta.tool_calls }
}

/** OpenAI 形状 → SDK 的 ChatMessage：工具结果并进对应的 tool_calls，不单独成条。 */
function toChatMessages(
  history: OpenAiMessage[],
  streamingText: string | null,
  streamingCalls: OpenAiToolCall[],
  failedToolIds: string[],
  assistantTimings: WeakMap<OpenAiMessage, AssistantTiming>,
  activeStartedAt: number | null,
): ChatMessage[] {
  const results = new Map<string, string>()
  for (const msg of history) {
    if (msg.role === "tool") results.set(msg.tool_call_id, msg.content)
  }

  const messages: ChatMessage[] = []
  for (const msg of history) {
    if (msg.role === "tool") continue
    if (msg.role === "user") {
      messages.push({ role: "user", content: msg.content, status: "completed" })
      continue
    }
    const timing = assistantTimings.get(msg)
    messages.push({
      role: "assistant",
      content: msg.content,
      status: timing?.status ?? "completed",
      ...(timing ? { timestamp: new Date(timing.startedAt).toISOString() } : {}),
      ...(timing?.durationMs === undefined ? {} : { duration_ms: timing.durationMs }),
      ...(msg.tool_calls?.length
        ? { tool_calls: msg.tool_calls.map((call) => toToolCallInfo(call, results, failedToolIds)) }
        : {}),
    })
  }

  if (streamingText !== null) {
    messages.push({
      role: "assistant",
      content: streamingText,
      status: "streaming",
      ...(activeStartedAt === null
        ? {}
        : { timestamp: new Date(activeStartedAt).toISOString() }),
      ...(streamingCalls.length
        ? { tool_calls: streamingCalls.map((call) => toToolCallInfo(call, results, failedToolIds)) }
        : {}),
    })
  }
  return messages
}

function toToolCallInfo(
  call: OpenAiToolCall,
  results: Map<string, string>,
  failedToolIds: string[],
): ToolCallInfo {
  const result = results.get(call.id)
  const failed = failedToolIds.includes(call.id)
  return {
    id: call.id,
    name: call.function.name,
    arguments: call.function.arguments,
    ...(result === undefined ? {} : { result }),
    status: result === undefined ? "pending" : failed ? "error" : "done",
  }
}
