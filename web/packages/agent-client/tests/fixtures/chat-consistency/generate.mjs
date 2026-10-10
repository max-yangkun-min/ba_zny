#!/usr/bin/env node
/**
 * 生成手写的聊天一致性样本（samples/*.json）。
 *
 * 每个场景用下面的小 DSL 按服务端真实顺序写出两样东西：
 *   1. socket 帧序列（turn:events 原始事件批次 + chat:start / chat:end 等控制事件），
 *      事件字段对照 core/runtime/loop.py、host/orchestrator/chat.py、server/bridge.py 的实际 emit；
 *   2. 同一时刻已经落盘的 session.jsonl 条目（和 Python HistoryStore 写入的形态一致，parent_id 线性相连）。
 *
 * REST 历史（GET /api/sessions/:id/turns）不是手写的：脚本把每个时刻的 session.jsonl 写进临时
 * workspace，调用 ba 里真实的 Go 历史处理器（history_parity_test.go 的 TestHistoryTurnsFixtureEndpoint
 * 测试缝）拿到服务端响应，原样存进样本。测试运行时只读 JSON，不需要 Go。
 *
 * 用法（仓库根目录或任意目录均可）：
 *   node web/packages/agent-client/tests/fixtures/chat-consistency/generate.mjs
 * 依赖本机 go；产物确定（固定 id、固定时间戳），重复运行应无 diff。
 */
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, "../../../../../..")
const BA_DIR = join(REPO_ROOT, "ba")
const SAMPLES_DIR = join(HERE, "samples")
const FORMAT = "blade-chat-consistency/v1"
const FIXTURE_USER = "fixture-user"

// 与 ba/internal/host/projections/display_names.go 的表一致；服务端会把它写进
// llm:tool_call:created / llm:response:done 的 display_name，新会话也持久化在 tool_calls 里。
const DISPLAY_NAMES = {
  AskUserQuestion: "向用户提问",
  Agent: "派生子智能体",
  Bash: "执行命令",
  Read: "读取文件",
  update_plan: "更新任务进度",
  workflow__run: "运行固定流程",
}

// 服务端工具注册表解析出来的 provider 名（tool:result:done 的 function.name 与 tool 条目的 name）。
const RESOLVED_NAMES = {
  AskUserQuestion: "builtin:AskUserQuestion",
  Agent: "fork:Agent",
  Bash: "bash:Bash",
  Read: "file_ops:Read",
  update_plan: "builtin:update_plan",
  workflow__run: "workflow:run",
}

class Scenario {
  constructor(name, meta) {
    this.name = name
    this.meta = meta
    this.sessionId = `fx-${name}`
    this.steps = []
    this.pending = []
    this.lastEntryId = null
    this.clock = 0
    this.entryCounter = 0
    this.turnCounter = 0
    this.chatRunCounter = 0
    this.persist({
      kind: "session_header",
      id: this.sessionId,
      model: "qwen3.5-122b",
      intent: meta.title,
      _noParent: true,
    })
  }

  now() {
    this.clock += 1
    const seconds = String(this.clock % 60).padStart(2, "0")
    const minutes = String(Math.floor(this.clock / 60)).padStart(2, "0")
    return `2026-09-24T02:${minutes}:${seconds}.000000+00:00`
  }

  /** 与 HistoryStore._generate_id 同形的 8 位十六进制 id（确定性）。 */
  entryId() {
    this.entryCounter += 1
    return `e${this.entryCounter.toString(16).padStart(7, "0")}`
  }

  /** build_loop_turn_id_factory：首轮是 uuid4，后续是 turn:<loop>:<n>:<hex>。 */
  turnId(loop, turnNumber) {
    this.turnCounter += 1
    const hex = this.turnCounter.toString(16).padStart(12, "0")
    if (turnNumber === 1) return `00000000-0000-4000-8000-${hex}`
    return `turn:${loop}:${turnNumber}:${hex.padStart(32, "0")}`
  }

  chatRunId() {
    this.chatRunCounter += 1
    return `run-${this.name}-${this.chatRunCounter}`
  }

  persist(entry) {
    const { _noParent, ...rest } = entry
    const id = rest.id ?? this.entryId()
    const record = { ...rest, id, timestamp: this.now() }
    if (!_noParent && this.lastEntryId) record.parent_id = this.lastEntryId
    if (rest.kind !== "session_header") this.lastEntryId = id
    this.steps.push({ persist: record })
    return id
  }

  persistAnnotation(entry) {
    const record = { ...entry, id: this.entryId(), timestamp: this.now() }
    this.steps.push({ persist: record })
  }

  /** 原始事件进入待发批次（bridge.py 按 200ms 攒批）。 */
  emit(type, payload) {
    this.pending.push({ type, payload })
  }

  flush() {
    if (this.pending.length === 0) return
    this.steps.push({
      frame: { event: "turn:events", data: { session_id: this.sessionId, events: this.pending } },
    })
    this.pending = []
  }

  /** 控制事件（chat:start / chat:end / system:error / 队列广播 …）：先冲掉已攒的原始事件。 */
  control(event, data) {
    this.flush()
    this.steps.push({ frame: { event, data: { session_id: this.sessionId, ...data } } })
  }

  mark(name) {
    this.flush()
    this.steps.push({ mark: name })
  }
}

// ---------------------------------------------------------------- 场景积木

function startRun(s, userText) {
  const chatRunId = s.chatRunId()
  const userEntryId = s.persist({
    kind: "message",
    loop_name: "root",
    message: { role: "user", content: userText, _display_content: userText },
  })
  s.control("chat:start", { message: userText, chat_run_id: chatRunId })
  s.run = { chatRunId, turnNumber: 0, firstTurnId: null }
  const firstTurnId = s.turnId("root", 1)
  s.run.firstTurnId = firstTurnId
  s.emit("memory:inject:none", { chat_run_id: chatRunId, turn_id: firstTurnId })
  s.emit("user:message", {
    entry_id: userEntryId,
    display_content: userText,
    start_reason: null,
    client_request_id: null,
    chat_run_id: chatRunId,
  })
  return userEntryId
}

function toolCallRecord(call) {
  return {
    id: call.id,
    type: "function",
    function: { name: call.name, arguments: call.arguments },
    display_name: DISPLAY_NAMES[call.name] ?? call.name,
  }
}

/**
 * 一次模型回合：loop:turn → 思考/正文增量 → 工具调用增量 → 落盘 assistant 条目 → llm:response:done。
 * 返回 turn_id（== 落盘的 assistant entry id，见 _engine_helpers.build_loop_turn_id_factory）。
 */
function modelTurn(s, options) {
  const loop = options.loop ?? "root"
  const state = options.loopState ?? s.run
  state.turnNumber += 1
  const turnId =
    loop === "root" && state.turnNumber === 1 && state.firstTurnId
      ? state.firstTurnId
      : s.turnId(loop, state.turnNumber)
  s.emit("loop:turn", {
    loop_name: loop,
    turn: state.turnNumber,
    turn_id: turnId,
    model: "qwen3.5-122b",
    context_window: 131072,
  })
  const blocks = []
  if (options.thinking) {
    for (const part of splitDeltas(options.thinking)) {
      s.emit("llm:thinking:delta", { loop_name: loop, content: part })
    }
    blocks.push({ type: "thinking", thinking: options.thinking })
  }
  if (options.flushAfterThinking) s.flush()
  const text = options.text ?? ""
  if (text) {
    for (const part of splitDeltas(text)) {
      s.emit("llm:content:delta", { loop_name: loop, content: part })
    }
    blocks.push({ type: "text", text })
  }
  if (options.flushAfterText) s.flush()
  options.afterStream?.()
  const calls = options.toolCalls ?? []
  for (const call of calls) {
    s.emit("llm:tool_call:created", {
      loop_name: loop,
      id: call.id,
      function: { name: call.name },
      display_name: DISPLAY_NAMES[call.name] ?? call.name,
    })
    s.emit("llm:tool_call:arguments:delta", {
      loop_name: loop,
      id: call.id,
      arguments_delta: call.arguments,
      display_name: DISPLAY_NAMES[call.name] ?? call.name,
    })
    blocks.push({ type: "tool_call", id: call.id, name: call.name, arguments: call.arguments })
  }
  if (options.interruptStreaming) {
    // 用户在流式输出途中点了停止（loop.py 的 CancelledError 分支）：落盘带 _interrupted 的半截消息。
    s.persist({
      id: turnId,
      kind: "message",
      loop_name: loop,
      message: {
        role: "assistant",
        content: text,
        _blocks: blocks,
        _interrupted: true,
        ...(options.thinking ? { _reasoning: options.thinking } : {}),
        _turn_id: turnId,
      },
    })
    s.emit("llm:content:done", { loop_name: loop })
    return turnId
  }
  if (options.failStreaming) {
    // 模型请求中途异常：落盘带 _error 的半截消息，随后 chat.py 发 system:error + chat:end(failed)。
    s.persist({
      id: turnId,
      kind: "message",
      loop_name: loop,
      message: {
        role: "assistant",
        content: text,
        _blocks: blocks,
        _error: true,
        _turn_id: turnId,
      },
    })
    s.emit("llm:content:done", { loop_name: loop })
    return turnId
  }
  const message = {
    role: "assistant",
    content: text,
    ...(calls.length ? { tool_calls: calls.map(toolCallRecord) } : {}),
    ...(options.thinking ? { _reasoning: options.thinking } : {}),
    _blocks: blocks,
    ...(options.parentFork ? { _parent_fork_tool_call_id: options.parentFork } : {}),
  }
  s.persist({ id: turnId, kind: "message", loop_name: loop, message })
  s.emit("llm:response:done", {
    loop_name: loop,
    role: "assistant",
    content: text,
    ...(calls.length
      ? {
          tool_calls: calls.map((call) => ({
            id: call.id,
            type: "function",
            function: { name: call.name, arguments: call.arguments },
            display_name: DISPLAY_NAMES[call.name] ?? call.name,
          })),
        }
      : {}),
    response_blocks: blocks,
    model: "qwen3.5-122b",
  })
  return turnId
}

/** 工具执行完成：落盘 role=tool 条目，再发 tool:result:done（loop.py _apply_tool_result 的顺序）。 */
function toolResult(s, options) {
  const loop = options.loop ?? "root"
  const resolved = RESOLVED_NAMES[options.name] ?? options.name
  s.persist({
    kind: "message",
    loop_name: loop,
    message: {
      role: "tool",
      tool_call_id: options.id,
      name: resolved,
      content: options.content,
      ...(options.isError ? { _error: true } : {}),
      _duration_ms: options.durationMs ?? 120,
      ...(options.parentFork ? { _parent_fork_tool_call_id: options.parentFork } : {}),
    },
  })
  s.emit("tool:result:done", {
    loop_name: loop,
    tool_call_id: options.id,
    function: { name: resolved },
    content: options.content,
    is_error: options.isError === true,
    duration_ms: options.durationMs ?? 120,
    started_at: null,
    skill_origin: null,
    ran_in_parallel: null,
  })
}

/** chat:end：原始事件先随最后一批下发，再发控制事件（bridge._flush_raw_events_then_chat_end）。 */
function endRun(s, status, extra = {}) {
  const payload = {
    status,
    duration_ms: 1500,
    chat_run_id: s.run.chatRunId,
    ...(status === "completed" ? { finish_reason: "stop" } : {}),
    ...extra,
  }
  s.emit("chat:end", payload)
  s.control("chat:end", payload)
  s.run = null
}

function splitDeltas(text) {
  const parts = []
  const size = Math.max(4, Math.ceil(text.length / 3))
  for (let index = 0; index < text.length; index += size) parts.push(text.slice(index, index + size))
  return parts
}

// ---------------------------------------------------------------- 场景

const scenarios = []

function define(name, meta, build) {
  scenarios.push({ name, meta, build })
}

define(
  "text-reply",
  { title: "纯文本回复", categories: ["text"] },
  (s) => {
    startRun(s, "帮我写一句本周例会的开场白")
    s.flush()
    s.mark("disconnect")
    modelTurn(s, { text: "各位同事早上好，本周例会我们先回顾上周的三项重点，再对齐接下来的安排。", flushAfterText: true })
    s.mark("replay_join")
    s.mark("reconnect")
    endRun(s, "completed")
  },
)

define(
  "thinking",
  { title: "推理后回复", categories: ["thinking"] },
  (s) => {
    startRun(s, "华东和华南哪个区域的增速更快？")
    s.flush()
    // 断线区间跨过推理增量那一批：这是 llm:thinking:delta 唯一的专门样本，重连路径不能被跳过
    s.mark("disconnect")
    modelTurn(s, {
      thinking: "需要比较两个区域的同比增速：华东 12%，华南 9%。",
      flushAfterThinking: true,
      text: "华东区域增速更快，同比 12%，高于华南的 9%。",
    })
    s.mark("replay_join")
    s.mark("reconnect")
    s.flush()
    endRun(s, "completed")
  },
)

define(
  "tool-success",
  { title: "工具成功", categories: ["tool_success"] },
  (s) => {
    startRun(s, "看一下工作区里有哪些报表")
    modelTurn(s, {
      text: "我先列一下工作区文件。",
      toolCalls: [{ id: "call_ls_1", name: "Bash", arguments: '{"command": "ls 报表", "description": "列出报表目录"}' }],
    })
    s.flush()
    s.mark("disconnect")
    toolResult(s, {
      id: "call_ls_1",
      name: "Bash",
      content: '{"command": "ls 报表", "exit_code": 0, "output": "一月.xlsx\\n二月.xlsx\\n", "truncated": false, "timed_out": false}',
    })
    s.flush()
    s.mark("replay_join")
    modelTurn(s, { text: "工作区里有两份报表：一月.xlsx 和 二月.xlsx。" })
    s.flush()
    s.mark("reconnect")
    endRun(s, "completed")
  },
)

define(
  "tool-error",
  { title: "工具失败", categories: ["tool_error"] },
  (s) => {
    startRun(s, "读取三月报表并派一个助手去汇总")
    modelTurn(s, {
      toolCalls: [{ id: "call_read_1", name: "Read", arguments: '{"file_path": "报表/三月.xlsx"}' }],
    })
    // file_ops 工具失败时返回 {"error": ...} 且 is_error=True（tool_host/_util.py）。
    toolResult(s, {
      id: "call_read_1",
      name: "Read",
      content: '{"error": "文件不存在: 报表/三月.xlsx"}',
      isError: true,
    })
    s.flush()
    s.mark("disconnect")
    modelTurn(s, {
      text: "三月报表不存在，我让助手换个方式处理。",
      toolCalls: [{ id: "call_agent_bad", name: "Agent", arguments: '{"prompt": "汇总一月和二月"}' }],
    })
    // fork.py 参数校验失败：纯文本结果 + is_error=True，文本本身不含 error 字段。
    toolResult(s, { id: "call_agent_bad", name: "Agent", content: "description 参数必填", isError: true })
    s.flush()
    s.mark("replay_join")
    modelTurn(s, { text: "派发助手失败了，请确认是否只汇总一月和二月。" })
    s.mark("reconnect")
    endRun(s, "completed")
  },
)

define(
  "tool-cancelled",
  { title: "工具执行中取消", categories: ["tool_cancelled"] },
  (s) => {
    startRun(s, "跑一下全量数据清洗")
    modelTurn(s, {
      text: "开始执行清洗脚本。",
      toolCalls: [{ id: "call_clean_1", name: "Bash", arguments: '{"command": "python clean.py --all", "description": "全量清洗"}' }],
    })
    s.flush()
    s.mark("replay_join")
    s.mark("disconnect")
    // 用户点停止：loop.py 给未完成的工具补一条中断结果（_error_result → {"error": ...}，is_error=True）。
    toolResult(s, {
      id: "call_clean_1",
      name: "Bash",
      content: '{"error": "执行已被中止（用户选择了停止）。"}',
      isError: true,
    })
    endRun(s, "interrupted")
    s.mark("reconnect")
  },
)

define(
  "streaming-interrupted",
  { title: "正文输出中取消", categories: ["stream_cancelled"] },
  (s) => {
    startRun(s, "写一份完整的季度总结")
    // 停止发生在流式输出途中：没有 llm:response:done，落盘 _interrupted 的半截消息。
    modelTurn(s, {
      text: "第三季度总结：一、营收",
      flushAfterText: true,
      interruptStreaming: true,
      afterStream: () => {
        s.mark("replay_join")
        s.mark("disconnect")
      },
    })
    endRun(s, "interrupted")
    s.mark("reconnect")
  },
)

const ASK_ARGUMENTS = JSON.stringify({
  questions: [
    {
      question: "汇总口径用哪一种？",
      options: [
        { label: "按自然月", description: "每月 1 日到月末" },
        { label: "按财务月", description: "上月 26 日到本月 25 日" },
      ],
    },
  ],
})
const ASK_RESULT = JSON.stringify({
  questions: [
    {
      question: "汇总口径用哪一种？",
      options: [
        { label: "按自然月", description: "每月 1 日到月末" },
        { label: "按财务月", description: "上月 26 日到本月 25 日" },
      ],
    },
  ],
})

function askRun(s) {
  startRun(s, "帮我汇总本季度销售额")
  modelTurn(s, {
    text: "开始之前先确认一下口径。",
    toolCalls: [{ id: "call_ask_1", name: "AskUserQuestion", arguments: ASK_ARGUMENTS }],
  })
  s.flush()
  s.mark("replay_join")
  // AskUserQuestion 正常执行：结果条目落盘 + tool:result:done，随后 chat:end(paused) 带 pause_tool_data。
  toolResult(s, { id: "call_ask_1", name: "AskUserQuestion", content: ASK_RESULT, durationMs: 0 })
  endRun(s, "paused", {
    finish_reason: "paused",
    pause_tool: "builtin:AskUserQuestion",
    pause_tool_data: {
      name: "builtin:AskUserQuestion",
      arguments: JSON.parse(ASK_ARGUMENTS),
      tool_call_id: "call_ask_1",
    },
  })
}

define(
  "ask-unanswered",
  { title: "提问未答", categories: ["ask_unanswered"] },
  (s) => {
    s.mark("disconnect")
    askRun(s)
    s.mark("reconnect")
  },
)

define(
  "ask-answered",
  { title: "提问已答", categories: ["ask_answered"] },
  (s) => {
    askRun(s)
    s.mark("disconnect")
    // fork_resume.py：根回路作答先落 ask_user_answer 条目并发带条目 id 和作答数据的事件，
    // 再按普通发言跑下一轮。
    const answer = "关于需要确认的问题，用户的回答如下：\n- 汇总口径用哪一种？ -> 按财务月"
    const answerData = { tool_call_id: "call_ask_1", selections: { 0: [1] }, custom: {}, answer }
    const entryId = s.persist({
      kind: "ask_user_answer",
      loop_name: "root",
      data: answerData,
    })
    s.emit("loop:ask_user_answer", {
      loop_name: "root", tool_call_id: "call_ask_1", entry_id: entryId, answer_data: answerData,
    })
    s.flush()
    startRun(s, answer)
    s.flush()
    s.mark("replay_join")
    modelTurn(s, { text: "好的，按财务月口径汇总：本季度销售额 1,280 万元。" })
    s.mark("reconnect")
    endRun(s, "completed")
  },
)

define(
  "plan-update",
  { title: "计划更新", categories: ["plan_update"] },
  (s) => {
    startRun(s, "整理客户名单并去重")
    modelTurn(s, {
      text: "我先列一下步骤。",
      toolCalls: [
        {
          id: "call_plan_1",
          name: "update_plan",
          arguments: JSON.stringify({
            explanation: "拆成三步",
            plan: [
              { step: "读取客户名单", status: "in_progress" },
              { step: "按手机号去重", status: "pending" },
              { step: "导出结果", status: "pending" },
            ],
          }),
        },
      ],
    })
    toolResult(s, { id: "call_plan_1", name: "update_plan", content: "Plan updated", durationMs: 1 })
    s.flush()
    s.mark("disconnect")
    modelTurn(s, {
      toolCalls: [
        {
          id: "call_plan_2",
          name: "update_plan",
          arguments: JSON.stringify({
            plan: [
              { step: "读取客户名单", status: "completed" },
              { step: "按手机号去重", status: "completed" },
              { step: "导出结果", status: "in_progress" },
            ],
          }),
        },
      ],
    })
    toolResult(s, { id: "call_plan_2", name: "update_plan", content: "Plan updated", durationMs: 1 })
    s.flush()
    s.mark("replay_join")
    modelTurn(s, { text: "名单已去重，共 1,024 位客户，结果导出到 客户名单_去重.xlsx。" })
    s.mark("reconnect")
    endRun(s, "completed")
  },
)

/**
 * server/session_message_queue.py QueuedMessage.to_payload：target_run_id / error 只在非空时出现，
 * client_request_id 与 execution_id 是内部字段不外发。
 */
function queueItem(id, content, position, version, status = "pending", extra = {}) {
  return {
    id,
    content,
    position,
    version,
    status,
    created_at: "2026-09-24T02:00:10+00:00",
    updated_at: `2026-09-24T02:00:${String(10 + version).padStart(2, "0")}+00:00`,
    ...(extra.targetRunId ? { target_run_id: extra.targetRunId } : {}),
    ...(extra.error !== undefined ? { error: extra.error } : {}),
  }
}

define(
  "queue",
  { title: "等待队列：入队、编辑、取消、出队执行", categories: ["queue"] },
  (s) => {
    const snapshot = (revision, items, paused = false) => ({
      revision,
      paused,
      pause_reason: null,
      items,
    })
    startRun(s, "统计上周工单数量")
    modelTurn(s, {
      text: "正在统计。",
      toolCalls: [{ id: "call_q_1", name: "Bash", arguments: '{"command": "python count.py", "description": "统计工单"}' }],
    })
    s.control("chat:queue:updated", snapshot(1, [queueItem("q1", "顺便按渠道拆一下", 0, 1)]))
    s.control("chat:queue:updated", snapshot(2, [queueItem("q1", "顺便按渠道和优先级拆一下", 0, 2)]))
    s.mark("disconnect")
    s.control(
      "chat:queue:updated",
      snapshot(3, [
        queueItem("q1", "顺便按渠道和优先级拆一下", 0, 2),
        queueItem("q2", "再导出一份表格", 1, 1),
      ]),
    )
    s.control("chat:queue:updated", snapshot(4, [queueItem("q1", "顺便按渠道和优先级拆一下", 0, 2)]))
    toolResult(s, {
      id: "call_q_1",
      name: "Bash",
      content: '{"command": "python count.py", "exit_code": 0, "output": "312\\n", "truncated": false, "timed_out": false}',
    })
    modelTurn(s, { text: "上周共 312 张工单。" })
    endRun(s, "completed")
    // 空闲后服务端领取队首条目并直接开跑：队列快照先变空，再出现这条发言。
    s.control("chat:queue:updated", snapshot(5, []))
    startRun(s, "顺便按渠道和优先级拆一下")
    s.flush()
    s.mark("replay_join")
    s.mark("reconnect")
    modelTurn(s, { text: "按渠道：电话 120、在线 150、邮件 42；高优先级 37 张。" })
    endRun(s, "completed")
  },
)

define(
  "queue-delivery",
  { title: "等待队列：立即补充、停止后暂停、接续启动失败", categories: ["queue", "queue_paused"] },
  (s) => {
    // 队列快照形态见 session_message_queue.py QueueSnapshot.to_payload；每次写库都 _bump_revision，
    // 但只有显式 _broadcast 的快照才会以 chat:queue:updated 发给客户端。
    const snapshot = (revision, items, pauseReason = null) => ({
      revision,
      paused: pauseReason !== null,
      pause_reason: pauseReason,
      items,
    })
    // socketio_chat_handlers._run：new_chat_run_id() 生成 run_<12 位十六进制>，登记为本轮的队列运行标识。
    const runId = "run_00000000a001"
    const deliverText = "顺便把汇总发给财务"
    const chartText = "再生成一份图表"
    startRun(s, "导出本月报表")
    modelTurn(s, {
      text: "正在导出。",
      toolCalls: [{ id: "call_export_1", name: "Bash", arguments: '{"command": "python export.py", "description": "导出报表"}' }],
    })
    s.control("chat:queue:updated", snapshot(1, [queueItem("qd1", deliverText, 0, 1)]))
    // 立即补充（deliver）：pending → delivering，绑定当前运行（target_run_id），version + 1。
    s.control(
      "chat:queue:updated",
      snapshot(2, [queueItem("qd1", deliverText, 0, 2, "delivering", { targetRunId: runId })]),
    )
    s.mark("replay_join")
    s.mark("disconnect")
    s.control(
      "chat:queue:updated",
      snapshot(3, [
        queueItem("qd1", deliverText, 0, 2, "delivering", { targetRunId: runId }),
        queueItem("qd2", chartText, 1, 1),
      ]),
    )
    // 用户点停止：工具补中断结果，chat:end(interrupted)。
    toolResult(s, {
      id: "call_export_1",
      name: "Bash",
      content: '{"error": "执行已被中止（用户选择了停止）。"}',
      isError: true,
    })
    endRun(s, "interrupted")
    // on_run_finished(interrupted)：release_deliveries 把没被接收的补充退回等待（去掉 target_run_id，
    // version + 1，revision 4，不广播），再 pause_if_active(user_stop)（revision 5，广播）。
    s.control(
      "chat:queue:updated",
      snapshot(5, [queueItem("qd1", deliverText, 0, 3), queueItem("qd2", chartText, 1, 1)], "user_stop"),
    )
    // 用户点「继续执行」：resume 清除暂停（revision 6，广播）并触发调度。
    s.control(
      "chat:queue:updated",
      snapshot(6, [queueItem("qd1", deliverText, 0, 3), queueItem("qd2", chartText, 1, 1)]),
    )
    // claim_next：队首被领取（claimed 不在队列视图里，version + 1，revision 7，广播）。
    s.control("chat:queue:updated", snapshot(7, [queueItem("qd2", chartText, 1, 1)]))
    // run_starter 返回 {"status": "error", "message": str(exc)}（socketio_chat_handlers 启动异常分支）：
    // revert_claim 退回等待并写入 error（version + 1，revision 8，广播），
    // 再 pause_if_active(run_failed)（revision 9，广播）。
    const startError = "沙盒启动失败：工作区挂载超时"
    s.control(
      "chat:queue:updated",
      snapshot(8, [
        queueItem("qd1", deliverText, 0, 5, "pending", { error: startError }),
        queueItem("qd2", chartText, 1, 1),
      ]),
    )
    s.control(
      "chat:queue:updated",
      snapshot(
        9,
        [queueItem("qd1", deliverText, 0, 5, "pending", { error: startError }), queueItem("qd2", chartText, 1, 1)],
        "run_failed",
      ),
    )
    s.mark("reconnect")
  },
)

define(
  "mode-switch",
  { title: "执行模式切到规划模式", categories: ["mode_switch"] },
  (s) => {
    startRun(s, "先说说这个项目的背景")
    modelTurn(s, { text: "这是一个面向财务团队的报销系统升级项目。" })
    endRun(s, "completed")
    s.mark("disconnect")
    // engine.switch_mode（executing → planning，不需要 finalize_planning）：先落 mode_change 条目，
    // 再发 mode:change（loop_name=root，from/to 为 ModeId 字符串）。运行之外发生，照常经 bridge 攒批下发。
    const entryId = s.persist({ kind: "mode_change", loop_name: "root", data: { from: "executing", to: "planning" } })
    s.emit("mode:change", { loop_name: "root", from: "executing", to: "planning", entry_id: entryId })
    s.flush()
    startRun(s, "帮我规划一下上线步骤")
    s.flush()
    s.mark("replay_join")
    s.mark("reconnect")
    modelTurn(s, { text: "上线分三步：灰度、全量、回收旧系统。" })
    endRun(s, "completed")
  },
)

define(
  "subagent",
  { title: "子智能体", categories: ["subagent"] },
  (s) => {
    startRun(s, "派一个助手核对两份合同的差异")
    modelTurn(s, {
      text: "我派一个助手去逐条核对。",
      toolCalls: [
        {
          id: "call_agent_1",
          name: "Agent",
          arguments: JSON.stringify({ description: "核对合同差异", prompt: "逐条比较 A、B 两份合同" }),
        },
      ],
    })
    s.flush()
    const loop = "agent:5e1f0c2a"
    const child = { turnNumber: 0, firstTurnId: null }
    s.emit("agent:start", {
      loop_name: loop,
      skill_id: null,
      description: "核对合同差异",
      prompt: "逐条比较 A、B 两份合同",
      parent_fork_tool_call_id: "call_agent_1",
      started_at: "2026-09-24T02:00:20+00:00",
      run_id: "subrun-1",
    })
    modelTurn(s, {
      loop,
      loopState: child,
      parentFork: "call_agent_1",
      toolCalls: [{ id: "call_diff_1", name: "Bash", arguments: '{"command": "diff A.txt B.txt", "description": "比较合同"}' }],
    })
    s.flush()
    s.mark("replay_join")
    s.mark("disconnect")
    toolResult(s, {
      loop,
      parentFork: "call_agent_1",
      id: "call_diff_1",
      name: "Bash",
      content: '{"command": "diff A.txt B.txt", "exit_code": 1, "output": "< 付款期限 30 天\\n> 付款期限 45 天\\n", "truncated": false, "timed_out": false}',
    })
    modelTurn(s, { loop, loopState: child, parentFork: "call_agent_1", text: "两份合同只有付款期限不同：30 天 vs 45 天。" })
    s.emit("agent:end", {
      loop_name: loop,
      skill_id: null,
      description: "核对合同差异",
      parent_fork_tool_call_id: "call_agent_1",
      ok: true,
      error: null,
      run_started_at: "2026-09-24T02:00:20+00:00",
      run_duration_ms: 3200,
      run_status: "completed",
    })
    s.flush()
    toolResult(s, { id: "call_agent_1", name: "Agent", content: "两份合同只有付款期限不同：30 天 vs 45 天。" })
    modelTurn(s, { text: "核对完成：唯一差异是付款期限（A 为 30 天，B 为 45 天）。" })
    s.mark("reconnect")
    endRun(s, "completed")
  },
)

function childAskRun(s) {
  const loop = "agent:child-ask"
  const description = "核对订单"
  const parentToolCallId = "call_agent_ask"
  const childToolCallId = "call_child_ask"
  const child = { turnNumber: 0, firstTurnId: null }
  const argumentsJson = '{"questions":[{"question":"订单编号是什么？","options":[{"label":"A-001","description":"使用测试订单"}],"multiSelect":false}]}'
  const resultJson = JSON.stringify({ questions: JSON.parse(argumentsJson).questions })
  const sourceLoop = { name: loop, description }
  const pauseToolData = {
    name: "builtin:AskUserQuestion",
    arguments: JSON.parse(argumentsJson),
    tool_call_id: childToolCallId,
  }
  const eventPauseData = { ...pauseToolData, parent_fork_tool_call_id: parentToolCallId, source_loop: sourceLoop }

  startRun(s, "派一个助手核对订单")
  modelTurn(s, {
    text: "我请助手核对订单信息。",
    toolCalls: [{ id: parentToolCallId, name: "Agent", arguments: '{"description":"核对订单","prompt":"确认订单编号"}' }],
  })
  s.flush()
  s.emit("agent:start", {
    loop_name: loop, skill_id: null, description, prompt: "确认订单编号",
    parent_fork_tool_call_id: parentToolCallId, started_at: "2026-09-24T02:00:20+00:00", run_id: "subrun-child-ask",
  })
  modelTurn(s, {
    loop, loopState: child, parentFork: parentToolCallId,
    toolCalls: [{ id: childToolCallId, name: "AskUserQuestion", arguments: argumentsJson }],
  })
  s.flush()
  toolResult(s, { loop, parentFork: parentToolCallId, id: childToolCallId, name: "AskUserQuestion", content: resultJson, durationMs: 0 })
  s.persist({
    kind: "child_pause", loop_name: "root",
    data: {
      child_loop_name: loop, child_pause_tool_call_id: childToolCallId,
      parent_fork_tool_call_id: parentToolCallId, source_loop: sourceLoop,
      pause_tool_data: { ...pauseToolData, source_loop: sourceLoop },
    },
  })
  s.emit("loop:child_pause", {
    loop_name: loop, child_loop_name: loop, child_pause_tool_call_id: childToolCallId,
    parent_loop_name: "root", parent_fork_tool_call_id: parentToolCallId,
    description, pause_tool_data: eventPauseData,
  })
  s.emit("agent:end", {
    loop_name: loop, skill_id: null, description, parent_fork_tool_call_id: parentToolCallId,
    ok: true, error: null, run_status: "paused", run_started_at: "2026-09-24T02:00:20+00:00", run_duration_ms: 1200,
  })
  s.flush()
  s.mark("replay_join")
  toolResult(s, { id: parentToolCallId, name: "Agent", content: "" })
  endRun(s, "paused", {
    finish_reason: "paused", pause_tool: "builtin:AskUserQuestion", pause_tool_data: eventPauseData,
  })
  return { loop, child, parentToolCallId, childToolCallId, description }
}

define(
  "child-ask-unanswered",
  { title: "子智能体提问未答", categories: ["subagent", "child_ask_unanswered"] },
  (s) => {
    s.mark("disconnect")
    childAskRun(s)
    s.mark("reconnect")
  },
)

define(
  "child-ask-answered",
  { title: "子智能体提问已答", categories: ["subagent", "child_ask_answered"] },
  (s) => {
    const { loop, child, parentToolCallId, childToolCallId, description } = childAskRun(s)
    s.mark("disconnect")
    const answer = "订单编号为 A-001"
    const answerData = { tool_call_id: childToolCallId, selections: { 0: [0] }, custom: {}, answer }
    const entryId = s.persist({ kind: "ask_user_answer", loop_name: loop, data: answerData })
    s.emit("loop:ask_user_answer", { loop_name: loop, tool_call_id: childToolCallId, entry_id: entryId, answer_data: answerData })
    s.flush()
    modelTurn(s, { loop, loopState: child, parentFork: parentToolCallId, text: "订单编号已确认：A-001。" })
    s.emit("agent:end", {
      loop_name: loop, skill_id: null, description, parent_fork_tool_call_id: parentToolCallId,
      ok: true, error: null, run_status: "completed", run_started_at: "2026-09-24T02:00:20+00:00", run_duration_ms: 2100,
    })
    s.persist({
      kind: "tool_result", loop_name: "root",
      data: { tool_call_id: parentToolCallId, function: { name: "fork:Agent" }, content: "订单编号已确认：A-001。", is_error: false },
    })
    s.flush()
    const chatRunId = s.chatRunId()
    s.run = { chatRunId, turnNumber: 0, firstTurnId: s.turnId("root", 1) }
    s.control("chat:start", { message: "", chat_run_id: chatRunId })
    s.emit("memory:inject:none", { chat_run_id: chatRunId, turn_id: s.run.firstTurnId })
    s.mark("replay_join")
    modelTurn(s, { text: "助手已核对，订单编号为 A-001。" })
    s.mark("reconnect")
    endRun(s, "completed")
  },
)

define(
  "workflow-run",
  { title: "工作流运行（含子智能体步骤）", categories: ["workflow_run", "subagent"] },
  (s) => {
    startRun(s, "跑一下月度汇总工作流")
    modelTurn(s, {
      toolCalls: [{ id: "call_wf_1", name: "workflow__run", arguments: '{"name": "月度汇总"}' }],
    })
    s.flush()
    // resources/runtime.py：工作流事件不带 loop_name，按 workflow_run_id 聚合。
    s.emit("workflow:run:start", { workflow_run_id: "wfr-1", tool_call_id: "call_wf_1", name: "月度汇总" })
    s.emit("workflow:step", { workflow_run_id: "wfr-1", step_id: "s1", desc: "读取销售表", kind: "step" })
    s.emit("workflow:log", { workflow_run_id: "wfr-1", text: "  └ 共 12 行" })
    s.emit("workflow:step", { workflow_run_id: "wfr-1", step_id: "s2", desc: "撰写摘要", kind: "agent" })
    s.flush()
    s.mark("replay_join")
    s.mark("disconnect")
    const loop = "agent:9b7d33e1"
    const child = { turnNumber: 0, firstTurnId: null }
    s.emit("agent:start", {
      loop_name: loop,
      skill_id: null,
      description: "撰写摘要",
      prompt: "根据销售表写三句话摘要",
      parent_fork_tool_call_id: "call_wf_1",
      started_at: "2026-09-24T02:00:30+00:00",
      run_id: "subrun-wf-1",
    })
    modelTurn(s, { loop, loopState: child, parentFork: "call_wf_1", text: "本月销售额 420 万，环比增长 6%，华东贡献最大。" })
    s.emit("agent:end", {
      loop_name: loop,
      skill_id: null,
      description: "撰写摘要",
      parent_fork_tool_call_id: "call_wf_1",
      ok: true,
      error: null,
      run_started_at: "2026-09-24T02:00:30+00:00",
      run_duration_ms: 2100,
      run_status: "completed",
    })
    s.emit("workflow:run:end", { workflow_run_id: "wfr-1", status: "done" })
    toolResult(s, {
      id: "call_wf_1",
      name: "workflow__run",
      content:
        "工作流「月度汇总」已完成。\n[workflow] 步骤 s1:读取销售表\n[workflow]   └ 共 12 行\n[workflow] 步骤 s2:撰写摘要(子智能体)",
      durationMs: 5200,
    })
    s.flush()
    s.mark("reconnect")
    modelTurn(s, { text: "月度汇总已完成：本月销售额 420 万，环比增长 6%。" })
    endRun(s, "completed")
  },
)

define(
  "compaction",
  { title: "上下文压缩", categories: ["compaction"] },
  (s) => {
    startRun(s, "继续分析上面的数据")
    s.flush()
    // compactor.py：compaction:* 不带 loop_name；压缩条目在 compaction:end 之前落盘。
    s.emit("compaction:start", {
      compaction_id: "cmp-1",
      tokens_before: 96000,
      trigger: "auto",
      started_at: "2026-09-24T02:00:40+00:00",
    })
    s.flush()
    s.mark("replay_join")
    s.mark("disconnect")
    const summary = "<compaction-summary>\n## 用户目标\n分析本季度销售数据\n</compaction-summary>"
    s.persist({
      kind: "compaction",
      loop_name: "root",
      message: { role: "user", content: summary },
      data: {
        compaction_id: "cmp-1",
        archive_dir: ".blade/history/archive/cmp-1",
        archived_files: [
          { tool_name: "bash:Bash", filename: "1.json", relative_path: "archive/cmp-1/1.json", size_bytes: 2048 },
        ],
        summary_range: { start: 0, end: 4 },
        tokens_before: 96000,
        tokens_after: 18000,
        saved_ratio: 0.8125,
        trigger: "auto",
        started_at: "2026-09-24T02:00:40+00:00",
        duration_ms: 3000,
      },
    })
    s.emit("compaction:end", {
      compaction_id: "cmp-1",
      tokens_before: 96000,
      tokens_after: 18000,
      saved_ratio: 0.8125,
      archived_count: 1,
      archived_files: [
        { tool_name: "bash:Bash", filename: "1.json", relative_path: "archive/cmp-1/1.json", size_bytes: 2048 },
      ],
      trigger: "auto",
      content: summary,
      started_at: "2026-09-24T02:00:40+00:00",
      duration_ms: 3000,
    })
    s.flush()
    modelTurn(s, { text: "压缩后继续：本季度销售额同比增长 12%。" })
    s.mark("reconnect")
    endRun(s, "completed")
  },
)

// 多页历史：服务端每页 3 个回合（history.page_size），8 个回合分三页。历史 / 回放路径进入会话时
// 只拿到最新一页，要连续「加载更早一页」才能补齐；实时 / 重连路径全程在线，窗口里本来就是全量。
define(
  "multi-page",
  { title: "多页历史", categories: ["history_pages"], pageSize: 3 },
  (s) => {
    const rounds = [
      ["一月的销售额是多少？", "一月销售额 380 万。"],
      ["二月呢？", "二月销售额 395 万，环比增长 4%。"],
      ["三月呢？", "三月销售额 420 万，环比增长 6%。"],
    ]
    for (const [question, answer] of rounds) {
      startRun(s, question)
      modelTurn(s, { text: answer })
      endRun(s, "completed")
    }
    startRun(s, "一季度合计多少？")
    s.flush()
    s.mark("disconnect")
    modelTurn(s, { text: "一季度合计 1195 万元，", flushAfterText: true })
    s.mark("replay_join")
    s.mark("reconnect")
    endRun(s, "completed")
  },
)

define(
  "error-turn",
  { title: "错误回合", categories: ["error_turn"] },
  (s) => {
    startRun(s, "把报告翻译成英文")
    s.flush()
    s.mark("disconnect")
    const failedTurnId = modelTurn(s, {
      text: "Quarterly report: revenue",
      flushAfterText: true,
      failStreaming: true,
      afterStream: () => s.mark("replay_join"),
    })
    const errorMessage = "模型服务暂时不可用，请稍后重试"
    s.persistAnnotation({
      kind: "turn_error",
      loop_name: "root",
      data: { turn_id: failedTurnId, error_message: errorMessage },
    })
    s.control("system:error", { message: errorMessage })
    endRun(s, "failed")
    s.mark("reconnect")
  },
)

// ---------------------------------------------------------------- Go 历史投影

let goBinary = null

function ensureGoBinary(workDir) {
  if (goBinary) return goBinary
  const output = join(workDir, "server.test")
  execFileSync("go", ["test", "-c", "-o", output, "./internal/server"], {
    cwd: BA_DIR,
    env: { ...process.env, GOWORK: "off" },
    stdio: ["ignore", "inherit", "inherit"],
  })
  goBinary = output
  return output
}

function projectWithGo(workDir, sessionId, entries) {
  const binary = ensureGoBinary(workDir)
  const workspace = mkdtempSync(join(workDir, "ws-"))
  const historyDir = join(workspace, sessionId, ".blade", "history")
  mkdirSync(historyDir, { recursive: true })
  // Go 加载器要求现代布局：会话根目录下同时有 workspace/ 与 .blade/。
  mkdirSync(join(workspace, sessionId, "workspace"), { recursive: true })
  writeFileSync(
    join(historyDir, "session.jsonl"),
    entries.map((entry) => JSON.stringify(entry)).join("\n") + (entries.length ? "\n" : ""),
  )
  const output = join(workspace, "turns.json")
  execFileSync(binary, ["-test.run", "^TestHistoryTurnsFixtureEndpoint$", "-test.count=1"], {
    cwd: join(BA_DIR, "internal", "server"),
    env: {
      ...process.env,
      BLADE_HISTORY_PARITY_WORKSPACE: workspace,
      BLADE_HISTORY_PARITY_SESSION: sessionId,
      BLADE_HISTORY_PARITY_USER: FIXTURE_USER,
      BLADE_HISTORY_PARITY_OUTPUT: output,
      BLADE_HISTORY_PARITY_QUERY: "",
    },
    stdio: ["ignore", "ignore", "inherit"],
  })
  const response = JSON.parse(readFileSync(output, "utf8"))
  rmSync(workspace, { recursive: true, force: true })
  return response
}

// ---------------------------------------------------------------- 输出

function buildSample(definition, workDir) {
  const s = new Scenario(definition.name, definition.meta)
  definition.build(s)
  s.flush()
  if (s.run) throw new Error(`${definition.name}: 最后一轮没有 chat:end`)

  const frames = []
  const entries = []
  /** 每条落盘条目之前已经发出的帧数。 */
  const framesBeforeEntry = []
  const marks = {}
  for (const step of s.steps) {
    if (step.persist) {
      entries.push(step.persist)
      framesBeforeEntry.push(frames.length)
    }
    if (step.frame) frames.push(step.frame)
    if (step.mark) marks[step.mark] = frames.length
  }
  // 快照 k：服务端已发出 k 帧时 REST 返回的历史。只包含已经随某一帧宣告过的落盘
  // （条目之后至少发出过一帧），即 REST 不超前于 socket：运行结束时的对账拿不到
  // 下一轮（用户稍后才作答/发言）的条目，中途对照也是同一时刻的同一份数据。
  // 全部帧发完之后（k = 帧数）所有条目可见。
  const countAt = (k) =>
    k >= frames.length ? entries.length : framesBeforeEntry.filter((before) => before < k).length
  const snapshots = []
  let previousCount = -1
  for (let k = 0; k <= frames.length; k += 1) {
    const count = countAt(k)
    if (count === previousCount) continue
    previousCount = count
    snapshots.push({
      from_frames: k,
      entry_count: count,
      response: projectWithGo(workDir, s.sessionId, entries.slice(0, count)),
    })
  }
  const paths = {}
  if (marks.replay_join !== undefined) paths.replay_join_at = marks.replay_join
  if (marks.disconnect !== undefined && marks.reconnect !== undefined) {
    paths.reconnect_gap = [marks.disconnect, marks.reconnect]
  }
  return {
    format: FORMAT,
    name: definition.name,
    title: definition.meta.title,
    categories: definition.meta.categories,
    source: "handwritten",
    session_id: s.sessionId,
    frames,
    history: {
      entries,
      snapshots,
      ...(definition.meta.pageSize ? { page_size: definition.meta.pageSize } : {}),
    },
    paths,
  }
}

function main() {
  mkdirSync(SAMPLES_DIR, { recursive: true })
  const workDir = mkdtempSync(join(tmpdir(), "chat-consistency-"))
  try {
    const only = process.argv.slice(2)
    for (const definition of scenarios) {
      if (only.length && !only.includes(definition.name)) continue
      const sample = buildSample(definition, workDir)
      const file = join(SAMPLES_DIR, `${definition.name}.json`)
      writeFileSync(file, `${JSON.stringify(sample, null, 2)}\n`)
      console.log(`wrote ${file} (${sample.frames.length} frames, ${sample.history.snapshots.length} snapshots)`)
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

main()
