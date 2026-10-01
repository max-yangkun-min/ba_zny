/**
 * 内置 Web 会话副作用（session-effects）：用真实 SessionHub + AgentSession 配假 socket / 假 client，
 * 经 socket 事件驱动，断言内置 Web 自己的界面动作（预览面板、面板未读、计划揭示、统计失效）。
 * 用例从旧 event-bridge.test.ts 的会话部分移过来。
 */
import { readFileSync } from "node:fs"
import { BladeClient, SessionHub, type AgentSession, type TurnProjection } from "@blade-hq/agent-client/internal"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { registerAppMirrorPopup } from "../../components/app-mirror/popup-registry"
import { isAppDevApplicationPreview } from "../lib/ui-meta"
import { useSessionStore } from "../stores/session-store"
import { useUiStore } from "../stores/ui-store"
import { installSessionEffects } from "./session-effects"
import { sessionRegistry } from "./session-registry"

type AnyHandler = (...args: unknown[]) => void

class FakeSocket {
  connected = false
  active = false
  emitted: Array<{ event: string; data: unknown }> = []
  /** 在回 ack 之前调用：模拟服务端在订阅应答前推送回放事件。 */
  beforeAck: ((event: string, data: unknown) => void) | null = null
  private handlers = new Map<string, Set<AnyHandler>>()
  readonly io = { on: (_event: string, _fn: AnyHandler) => undefined }

  on(event: string, fn: AnyHandler): void {
    let set = this.handlers.get(event)
    if (!set) {
      set = new Set()
      this.handlers.set(event, set)
    }
    set.add(fn)
  }

  off(event: string, fn: AnyHandler): void {
    this.handlers.get(event)?.delete(fn)
  }

  emit(event: string, data?: unknown): void {
    this.emitted.push({ event, data })
  }

  timeout(_ms: number) {
    return {
      emit: (event: string, data: unknown, cb: (err: Error | null, response?: unknown) => void) => {
        this.emitted.push({ event, data })
        this.beforeAck?.(event, data)
        const response = event === "chat:send" ? { status: "accepted" } : { ok: true, is_running: false }
        queueMicrotask(() => cb(null, response))
      },
    }
  }

  connect(): void {
    if (this.connected) return
    this.connected = true
    this.fire("connect")
  }

  disconnect(): void {
    this.connected = false
  }

  fire(event: string, ...args: unknown[]): void {
    for (const fn of [...(this.handlers.get(event) ?? [])]) fn(...args)
  }

  subscribeCount(sessionId: string): number {
    return this.emitted.filter(
      (entry) =>
        entry.event === "session:subscribe" &&
        (entry.data as { session_id?: string }).session_id === sessionId,
    ).length
  }
}

const cleanups: Array<() => void> = []

/** 建一个装好会话副作用的 AgentSession；历史取 `history`。 */
async function connectWithEffects(
  sessionId: string,
  options: { history?: TurnProjection[]; socket?: FakeSocket } = {},
): Promise<{ session: AgentSession; socket: FakeSocket }> {
  const socket = options.socket ?? new FakeSocket()
  const client = {
    options: { baseUrl: "http://test.local" },
    requestCommand: BladeClient.prototype.requestCommand,
    socket: () => socket,
    sessions: {
      getSessionTurnsPage: vi.fn(async () => ({
        turns: options.history ?? [],
        nextBefore: null,
        currentMode: "executing" as const,
      })),
      getSessionTurnCommands: vi.fn(async () => []),
      getSession: vi.fn(async () => ({})),
    },
  } as unknown as BladeClient
  const session = await new SessionHub(client).connect(sessionId, {
    setup: (created) => {
      cleanups.push(installSessionEffects(created))
    },
  })
  cleanups.push(() => session.dispose())
  // 右侧面板是全局共享的，只响应当前会话；需要测后台会话时再显式清掉
  useSessionStore.getState().setActiveSession(sessionId)
  return { session, socket }
}

async function settle() {
  for (let index = 0; index < 3; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

function planTurn(turnId: string, toolCallId: string): TurnProjection {
  return {
    id: turnId,
    sequence: 1,
    turn_id: turnId,
    loop_id: "root",
    role: "assistant",
    status: "completed",
    blocks: [],
    tool_calls: [
      {
        id: toolCallId,
        tool_name: "update_plan",
        display_name: "更新任务进度",
        arguments: JSON.stringify({ plan: [{ step: "验证实时更新", status: "in_progress" }] }),
        result: "Plan updated",
        status: "done",
      },
    ],
    model: null,
    usage: null,
    duration_ms: 0,
  }
}

/** 一次完整的根 update_plan 调用（raw 事件）。 */
function rawPlanEvents(id: string) {
  return [
    { type: "loop:turn", payload: { loop_name: "root", turn_id: `${id}-turn` } },
    {
      type: "llm:tool_call:created",
      payload: {
        loop_name: "root",
        id,
        function: {
          name: "update_plan",
          arguments: JSON.stringify({ plan: [{ step: id, status: "in_progress" }] }),
        },
      },
    },
    { type: "tool:result:done", payload: { loop_name: "root", tool_call_id: id, content: "Plan updated" } },
  ]
}

function bashTurn(
  turnId: string,
  toolCall: { id: string; command: string; status: "pending" | "streaming" | "done"; result?: string },
  status: TurnProjection["status"] = "completed",
): TurnProjection {
  return {
    id: turnId,
    sequence: 1,
    turn_id: turnId,
    loop_id: "root",
    role: "assistant",
    status,
    blocks: [],
    tool_calls: [
      {
        id: toolCall.id,
        tool_name: "Bash",
        display_name: "运行命令",
        arguments: JSON.stringify({ command: toolCall.command }),
        status: toolCall.status,
        ...(toolCall.result !== undefined ? { result: toolCall.result } : {}),
      },
    ],
  }
}

/** 判定唯一认输出里的成功标记（见 agent-computer-command.ts），构造真实的成功输出。 */
const LAUNCH_SUCCEEDED = JSON.stringify({
  exit_code: 0,
  output: "已启动 /opt/apps/afsim/bin/warlock.sh（display=:99, 1920x1080）。用 screenshot 确认画面。",
})

beforeEach(() => {
  useUiStore.getState().setRightPanelAutoJump(true)
  useUiStore.getState().setActiveRightTab("situation")
  useUiStore.setState({ rightPanelUnreadTabs: [] })
})

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  useSessionStore.getState().clearActiveSession()
})

describe("App Dev preview routing", () => {
  it("只把 URL 预览路由到应用入口", () => {
    expect(
      isAppDevApplicationPreview({ resourceUri: "http://localhost:21000", target: "preview", height: 240 }, true),
    ).toBe(true)
  })

  it("保留 App Dev 的通用 HTML 预览产物", () => {
    expect(
      isAppDevApplicationPreview({ resourceHTML: "<main>报告</main>", target: "preview", height: 240 }, true),
    ).toBe(false)
  })
})

describe("HTML 文件局部编辑预览", () => {
  it("局部编辑保留文件引用，刷新读取完整 HTML 而不是差异片段", async () => {
    const sessionId = "session-html-edit-preview"
    const { socket } = await connectWithEffects(sessionId)
    useUiStore.getState().clearArtifacts()
    useUiStore.getState().upsertArtifact({ type: "html", key: "report.html", content: "<p>old</p>" })
    try {
      socket.fire("artifact:updated", {
        session_id: sessionId, file_path: "report.html", title: "report.html",
        content_type: "html", content: "", old_string: "old", new_string: "new",
      })
      expect(useUiStore.getState().artifacts).toHaveLength(1)
      expect(useUiStore.getState().artifacts[0]).toMatchObject({
        type: "resource-file", key: "report.html", content: "report.html", bridgeSessionId: sessionId,
      })
      socket.fire("artifact:updated", {
        session_id: sessionId, file_path: "notes.md", title: "notes.md",
        content_type: "markdown", content: "", old_string: "old", new_string: "new",
      })
      expect(useUiStore.getState().artifacts.find((target) => target.key === "notes.md"))
        .toMatchObject({ type: "diff", content: "new", oldContent: "old" })
    } finally {
      useUiStore.getState().clearArtifacts()
    }
  })
})

describe("durable file artifact previews", () => {
  it.each(["live", "bootstrap", "reconnect"] as const)("real Go Write preserves preview selection during %s delivery", async (source) => {
    const fixture = JSON.parse(readFileSync(new URL(
      "../../../../../../ba/internal/runner/testdata/artifact_events.json", import.meta.url,
    ), "utf8")) as {
      records: Array<{ log_seq: number; events: Array<{ type: string; payload: { turn?: TurnProjection } }> }>
      expected_artifact: { file_path: string; title: string; content: string }
    }
    const history = fixture.records.flatMap((record) => record.events.flatMap((event) =>
      event.type === "turn:snapshot" && event.payload.turn ? [event.payload.turn] : []))
    const socket = new FakeSocket()
    const events = fixture.records.map((record) => ({ type: "log:record", log_seq: record.log_seq, payload: record }))
    const replayOnSubscribe = (event: string) => {
      if (event === "session:subscribe") socket.fire("turn:events", { session_id: "s1", replayed: true, events })
    }
    if (source === "bootstrap") socket.beforeAck = replayOnSubscribe
    useSessionStore.getState().setActiveSession("s1")
    useUiStore.getState().clearArtifacts()
    useUiStore.getState().upsertArtifact({ type: "markdown", key: "current.md", title: "Current", content: "Selected preview" })
    useUiStore.setState({ filePreviewVisible: true, rightPanelCollapsed: false })
    const selected = useUiStore.getState().artifacts[0]
    try {
      const { session } = await connectWithEffects("s1", { history, socket })
      if (source === "live") socket.fire("turn:events", { session_id: "s1", events })
      if (source === "reconnect") {
        socket.beforeAck = replayOnSubscribe
        await session._rejoinAfterReconnect()
      }
      if (source === "live") {
        expect(useUiStore.getState().artifacts).toHaveLength(2)
        expect(useUiStore.getState().artifacts[useUiStore.getState().activeArtifactIndex]).toMatchObject({
          key: fixture.expected_artifact.file_path, type: "csv",
          title: fixture.expected_artifact.title, content: fixture.expected_artifact.content,
        })
      } else {
        expect(useUiStore.getState().artifacts).toEqual([selected])
        expect(useUiStore.getState().activeArtifactIndex).toBe(0)
        expect(useUiStore.getState().rightPanelUnreadTabs).not.toContain("files")
      }
    } finally {
      useUiStore.getState().clearArtifacts()
      useUiStore.setState({ filePreviewVisible: false })
    }
  })

  it.each([
    { path: "docs/report.md", active: true, visible: true },
    { path: ".cache/report.md", active: true, visible: false },
    { path: "src/app.ts", active: true, visible: false },
    { path: "docs/report.md", active: false, visible: false },
  ])("$path in active session=$active preserves preview eligibility", async ({ path, active, visible }) => {
    const sessionId = "durable-artifact-preview"
    const { socket } = await connectWithEffects(sessionId)
    if (!active) useSessionStore.getState().setActiveSession("other-session")
    useUiStore.getState().clearArtifacts()
    try {
      const record = { type: "log:record", log_seq: 1, payload: { kind: "message", events: [
        { type: "log:notification", payload: { event: { type: "artifact:created", payload: {
          file_path: path, content_type: "markdown", title: "Report", content: "# Report",
        } } } },
      ] } }
      socket.fire("turn:events", { session_id: sessionId, events: [record] })
      const artifacts = useUiStore.getState().artifacts
      expect(artifacts).toHaveLength(visible ? 1 : 0)
      if (visible) expect(artifacts[0]).toMatchObject({
        key: path, type: "markdown", title: "Report", content: "# Report",
      })
      socket.fire("turn:events", { session_id: sessionId, replayed: true, events: [record] })
      expect(useUiStore.getState().artifacts).toBe(artifacts)
    } finally {
      useUiStore.getState().clearArtifacts()
    }
  })
})

describe("实时任务进度信号", () => {
  it("历史加载建立已完成基线，只有新出现的根 update_plan 才递增且只递增一次", async () => {
    const sessionId = "session-live-plan"
    const history = planTurn("turn-plan", "plan-1")
    const { session, socket } = await connectWithEffects(sessionId, { history: [history] })
    expect(session.getState().turns[0]?.tool_calls[0]?.id).toBe("plan-1")
    expect(sessionRegistry.planRevealRevision(sessionId)).toBe(0)

    socket.fire("turn:end", { ...history, session_id: sessionId })
    expect(sessionRegistry.planRevealRevision(sessionId)).toBe(0)

    const newPlan = planTurn("turn-plan-2", "plan-2")
    socket.fire("turn:end", { ...newPlan, session_id: sessionId })
    expect(sessionRegistry.planRevealRevision(sessionId)).toBe(1)

    socket.fire("turn:end", { ...newPlan, session_id: sessionId })
    expect(sessionRegistry.planRevealRevision(sessionId)).toBe(1)
  })

  // 旧运行时先订阅再取首屏历史，才有「订阅后才回来的 REST 结果吞掉实时信号」的竞态；新运行时进入会话时
  // 先取历史再订阅，这里改为验证首屏历史为空时，随后实时完成的计划照常揭示一次。
  it("首屏历史为空、随后实时完成的计划揭示一次", async () => {
    const sessionId = "session-rest-live-race"
    const { socket } = await connectWithEffects(sessionId)
    expect(sessionRegistry.planRevealRevision(sessionId)).toBe(0)

    socket.fire("turn:events", { session_id: sessionId, events: rawPlanEvents("race-plan") }, () => undefined)
    expect(sessionRegistry.planRevealRevision(sessionId)).toBe(1)

    socket.fire("turn:events", { session_id: sessionId, events: rawPlanEvents("race-plan") }, () => undefined)
    expect(sessionRegistry.planRevealRevision(sessionId)).toBe(1)
  })

  it("断线重连回放只更新任务基线，随后真正实时的更新才递增", async () => {
    const sessionId = "session-reconnect-plan"
    const socket = new FakeSocket()
    socket.beforeAck = (event, data) => {
      if (event !== "session:subscribe" || (data as { session_id?: string }).session_id !== sessionId) return
      const count = socket.subscribeCount(sessionId)
      const replay = (id: string) =>
        socket.fire("turn:events", { session_id: sessionId, events: rawPlanEvents(id), replayed: true }, () => undefined)
      if (count === 1) {
        replay("initial-plan")
        replay("bootstrap-plan")
      } else if (count === 2) {
        replay("replayed-plan")
      }
    }
    await connectWithEffects(sessionId, { socket, history: [planTurn("initial-plan-turn", "initial-plan")] })
    // 进入会话：历史里已有的计划只建基线；订阅回放里新出现的（运行中刚更新的）展开一次。
    expect(sessionRegistry.planRevealRevision(sessionId)).toBe(1)

    socket.disconnect()
    socket.fire("disconnect")
    socket.connect()
    await vi.waitFor(() => expect(socket.subscribeCount(sessionId)).toBe(2))
    await settle()
    // 断线重连的回放只更新基线
    expect(sessionRegistry.planRevealRevision(sessionId)).toBe(1)

    socket.fire("turn:events", { session_id: sessionId, events: rawPlanEvents("replayed-plan") }, () => undefined)
    expect(sessionRegistry.planRevealRevision(sessionId)).toBe(1)

    socket.fire("turn:events", { session_id: sessionId, events: rawPlanEvents("live-plan") }, () => undefined)
    expect(sessionRegistry.planRevealRevision(sessionId)).toBe(2)
  })
})

describe("chrome shutdown 不该把右侧面板拽回浏览器标签", () => {
  it("chrome shutdown 不触发面板跳转，其它 chrome 命令只提示未读", async () => {
    const sessionId = "session-shutdown-panel"
    const { socket } = await connectWithEffects(sessionId)

    socket.fire("turn:end", {
      ...bashTurn("turn-shutdown", { id: "call-shutdown", command: "chrome shutdown --confirm", status: "done" }),
      session_id: sessionId,
    })
    // 正准备关浏览器，面板不该被这条命令自己重新拽出来——不然镜像流一连上
    // viewers 又变回 >0，关闭这个动作实际就没生效（这正是触发这次改动的 bug）。
    expect(useUiStore.getState().activeRightTab).toBe("situation")
    expect(useUiStore.getState().rightPanelUnreadTabs).not.toContain("browser")

    socket.fire("turn:end", {
      ...bashTurn("turn-open", { id: "call-open", command: "chrome open http://localhost:3000", status: "done" }),
      session_id: sessionId,
    })
    // 对照组：普通浏览器操作仍然提示未读，不能被这次改动误伤。
    expect(useUiStore.getState().activeRightTab).toBe("situation")
    expect(useUiStore.getState().rightPanelUnreadTabs).toContain("browser")
  })

  // 复合命令：shutdown 之外还带着别的浏览器动作时，不能把整条命令当纯 shutdown
  // 抑制掉面板提示——后半段的 `chrome new` 才是这次工具调用真正要看的东西。
  it("shutdown 之外还有别的浏览器动作的复合命令仍提示未读", async () => {
    const sessionId = "session-composite-panel"
    const { socket } = await connectWithEffects(sessionId)

    socket.fire("turn:end", {
      ...bashTurn("turn-composite", {
        id: "call-composite",
        command: "chrome shutdown && chrome new http://localhost:3000",
        status: "done",
      }),
      session_id: sessionId,
    })

    expect(useUiStore.getState().activeRightTab).toBe("situation")
    expect(useUiStore.getState().rightPanelUnreadTabs).toContain("browser")
  })

  // 工具调用参数是流式到达的，前半段单看可能刚好是一条完整的纯 chrome shutdown（后面还要接
  // && chrome new ... 但还没流到）。过早去重会让参数变成复合命令后永远评估不到——同一条最终命令，
  // 历史一次性加载会提示，流式却不会，违反"流式与历史必须产生相同结果"。
  it("流式参数从纯 shutdown 增量变成复合命令时也要提示未读（不能被过早的去重拦住）", async () => {
    const sessionId = "session-streaming-composite"
    const { socket } = await connectWithEffects(sessionId)
    const streamingTurn = (command: string) => ({
      ...bashTurn("turn-streaming-composite", { id: "call-streaming-composite", command, status: "streaming" }, "streaming"),
      session_id: sessionId,
    })

    // 第一次到达的增量参数恰好是一条完整、可解析的纯 shutdown：不该提示，这一步是对的。
    socket.fire("turn:start", streamingTurn("chrome shutdown"))
    expect(useUiStore.getState().rightPanelUnreadTabs).not.toContain("browser")

    // 参数继续流入，变成复合命令：这次必须提示未读，不能因为上一步的判断被去重拦住。
    socket.fire("turn:start", streamingTurn("chrome shutdown && chrome new http://localhost:3000"))
    expect(useUiStore.getState().activeRightTab).toBe("situation")
    expect(useUiStore.getState().rightPanelUnreadTabs).toContain("browser")
  })

  it("保留区里的后台会话不动当前会话的右侧面板", async () => {
    const sessionId = "session-background-panel"
    const { socket } = await connectWithEffects(sessionId)
    useSessionStore.getState().setActiveSession("session-foreground")

    socket.fire("turn:end", {
      ...bashTurn("turn-bg-open", { id: "call-bg-open", command: "chrome open http://localhost:3000", status: "done" }),
      session_id: sessionId,
    })
    expect(useUiStore.getState().rightPanelUnreadTabs).not.toContain("browser")
  })
})

describe("电脑镜像独立窗口已打开时不抢面板标签", () => {
  it("computer launch 命中时，已登记的独立窗口应阻止面板自动跳转到 app-mirror", async () => {
    // 独立窗口（AppMirrorViewer「新窗口打开」，见 popup-registry.ts）和面板标签是两块独立的画面：
    // 用户已经在独立窗口里围观时，agent 再调用一次 computer launch 不该动面板标签。
    const sessionId = "session-app-mirror-popup"
    registerAppMirrorPopup(sessionId, { closed: false } as unknown as Window)
    const { socket } = await connectWithEffects(sessionId)

    socket.fire("turn:end", {
      ...bashTurn("turn-computer-launch", {
        id: "call-computer-launch",
        command: "computer launch --exec /opt/apps/afsim/bin/warlock.sh",
        status: "done",
        // 先让 launch 本身被判定为真的成功，测的才是"独立窗口开没开"这条逻辑。
        result: LAUNCH_SUCCEEDED,
      }),
      session_id: sessionId,
    })

    expect(useUiStore.getState().activeRightTab).toBe("situation")
    expect(useUiStore.getState().rightPanelUnreadTabs).not.toContain("app-mirror")
  })

  it("没有独立窗口时，computer launch 只标记 app-mirror 未读（对照组）", async () => {
    const sessionId = "session-app-mirror-no-popup"
    const { socket } = await connectWithEffects(sessionId)

    socket.fire("turn:end", {
      ...bashTurn("turn-computer-launch-no-popup", {
        id: "call-computer-launch-no-popup",
        command: "computer launch --exec /opt/apps/afsim/bin/warlock.sh",
        status: "done",
        result: LAUNCH_SUCCEEDED,
      }),
      session_id: sessionId,
    })

    expect(useUiStore.getState().activeRightTab).toBe("situation")
    expect(useUiStore.getState().rightPanelUnreadTabs).toContain("app-mirror")
  })
})

describe("computer launch 只有真的启动成功才展示/跳转电脑镜像面板", () => {
  // 可执行文件缺失、不可执行、启动后随即退出这些 appmirrord 侧的失败，Bash 工具调用本身仍然是
  // status:"done"（命令返回非零退出码不算工具调用失败）；只看参数就提示会把用户带到空面板。

  it("Bash 调用还在跑（status 非终态）时不展示，不占用去重集合", async () => {
    const sessionId = "session-app-mirror-pending"
    const { socket } = await connectWithEffects(sessionId)
    const command = "computer launch --exec /opt/apps/afsim/bin/warlock.sh"

    socket.fire("turn:start", {
      ...bashTurn("turn-computer-launch-pending", { id: "call-computer-launch-pending", command, status: "pending" }, "streaming"),
      session_id: sessionId,
    })
    expect(useUiStore.getState().activeRightTab).toBe("situation")
    expect(useUiStore.getState().rightPanelUnreadTabs).not.toContain("app-mirror")

    // 同一个 tool_call.id 更新为成功之后应该正常提示未读——还在跑的那一次没有被误标成"已处理"。
    socket.fire("turn:end", {
      ...bashTurn("turn-computer-launch-pending", {
        id: "call-computer-launch-pending",
        command,
        status: "done",
        result: LAUNCH_SUCCEEDED,
      }),
      session_id: sessionId,
    })
    expect(useUiStore.getState().activeRightTab).toBe("situation")
    expect(useUiStore.getState().rightPanelUnreadTabs).toContain("app-mirror")
  })

  it("exec 不存在/不可执行/启动后随即退出（result.exit_code 非零）时不展示面板", async () => {
    const sessionId = "session-app-mirror-failed"
    const { socket } = await connectWithEffects(sessionId)

    socket.fire("turn:end", {
      ...bashTurn("turn-computer-launch-failed", {
        id: "call-computer-launch-failed",
        command: "computer launch --exec /opt/apps/missing/bin/foo",
        status: "done",
        result: JSON.stringify({ exit_code: 1, output: "拉起目标应用失败" }),
      }),
      session_id: sessionId,
    })

    expect(useUiStore.getState().activeRightTab).toBe("situation")
    expect(useUiStore.getState().rightPanelUnreadTabs).not.toContain("app-mirror")
  })
})

describe("生成速度只在请求完成后刷新", () => {
  it("delta 不取统计，完成批只失效一次，重放不触发", async () => {
    const sessionId = "stats-settlement"
    const queryClient = new QueryClient()
    const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries")
    const global = globalThis as { __agentQueryClient?: QueryClient }
    const previous = global.__agentQueryClient
    global.__agentQueryClient = queryClient
    const statsCalls = () =>
      invalidateQueries.mock.calls.filter(([filters]) => filters?.queryKey?.[0] === "session-stats")
    const done = { type: "llm:response:done", payload: { loop_name: "root", usage: { completion_tokens: 100 } } }
    try {
      const { socket } = await connectWithEffects(sessionId)
      socket.fire("turn:events", { session_id: sessionId, events: [
        { type: "loop:turn", payload: { loop_name: "root", turn_id: "stats-turn" } },
        { type: "llm:content:delta", payload: { loop_name: "root", content: "你好".repeat(500) } },
      ] }, () => undefined)
      expect(statsCalls()).toHaveLength(0)

      socket.fire("turn:events", { session_id: sessionId, events: [done, done] }, () => undefined)
      expect(statsCalls()).toHaveLength(1)

      invalidateQueries.mockClear()
      socket.fire("turn:events", { session_id: sessionId, replayed: true, events: [
        { type: "loop:turn", payload: { loop_name: "root", turn_id: "replayed-turn" } },
        { type: "llm:content:delta", payload: { loop_name: "root", content: "回放" } },
        done,
      ] }, () => undefined)
      await settle()
      expect(statsCalls()).toHaveLength(0)
    } finally {
      global.__agentQueryClient = previous
    }
  })
})
