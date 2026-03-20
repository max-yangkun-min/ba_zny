import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { handleSessionManagerEvent, planStepsToTasks } from "../server/app.js"

describe("server app task sync", () => {
  const workspaces: string[] = []

  afterEach(async () => {
    vi.restoreAllMocks()
    while (workspaces.length > 0) {
      const workspace = workspaces.pop()
      if (workspace) {
        await rm(workspace, { recursive: true, force: true })
      }
    }
  })

  it("returns empty array for invalid steps", () => {
    expect(planStepsToTasks([])).toEqual([])
    expect(planStepsToTasks([null, undefined, 42, "string"])).toEqual([])
    expect(planStepsToTasks([{ id: "x" }])).toEqual([]) // missing title
    expect(planStepsToTasks([{ title: "x" }])).toEqual([]) // missing id
  })

  it("flattens nested plan steps into task payloads", () => {
    expect(
      planStepsToTasks([
        {
          id: "step-1",
          title: "Root",
          skill: "planner",
          depends_on: [],
          steps: [
            {
              id: "step-1-1",
              title: "Child",
              skill: "coder",
              dependsOn: ["step-1"],
            },
          ],
        },
        {
          id: "step-2",
          title: "Second",
          skill: "reviewer",
          depends_on: ["step-1-1"],
        },
      ]),
    ).toEqual([
      {
        id: "step-1",
        goal: "Root",
        skills: ["planner"],
        depends_on: [],
        status: "pending",
        result_summary: "",
        number: "1",
      },
      {
        id: "step-1-1",
        goal: "Child",
        skills: ["coder"],
        depends_on: ["step-1"],
        status: "pending",
        result_summary: "",
        number: "1.1",
      },
      {
        id: "step-2",
        goal: "Second",
        skills: ["reviewer"],
        depends_on: ["step-1-1"],
        status: "pending",
        result_summary: "",
        number: "2",
      },
    ])
  })

  it("emits task:synced when planning phase exits", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "pi-server-app-"))
    workspaces.push(workspace)
    const sessionId = "sess-1"
    const sessionRoot = join(workspace, "sessions", sessionId)
    await mkdir(sessionRoot, { recursive: true })
    await writeFile(
      join(sessionRoot, "plan.yaml"),
      `
title: Demo Plan
steps:
  - id: discover
    title: Discover
    skill: search
    depends_on: []
    steps:
      - id: implement
        title: Implement
        skill: code
        depends_on: [discover]
  - id: verify
    title: Verify
    skill: test
    depends_on: [implement]
`,
      "utf8",
    )

    const events: Array<{ name: string; data: unknown }> = []
    const io = {
      to: vi.fn(() => ({
        emit(name: string, data: unknown) {
          events.push({ name, data })
        },
      })),
    }

    await handleSessionManagerEvent({
      io: io as never,
      bridges: new Map(),
      phaseBySession: new Map(),
      sessionManager: {
        getSessionFileRoot: () => sessionRoot,
      },
      event: {
        type: "planning:phase",
        sessionId,
        phase: "executing",
      },
    })

    expect(events).toEqual([
      {
        name: "planning:exit",
        data: { session_id: sessionId },
      },
      {
        name: "task:synced",
        data: {
          session_id: sessionId,
          tasks: [
            {
              id: "discover",
              goal: "Discover",
              skills: ["search"],
              depends_on: [],
              status: "pending",
              result_summary: "",
              number: "1",
            },
            {
              id: "implement",
              goal: "Implement",
              skills: ["code"],
              depends_on: ["discover"],
              status: "pending",
              result_summary: "",
              number: "1.1",
            },
            {
              id: "verify",
              goal: "Verify",
              skills: ["test"],
              depends_on: ["implement"],
              status: "pending",
              result_summary: "",
              number: "2",
            },
          ],
        },
      },
    ])
  })

  it("emits empty tasks when plan.yaml is missing", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "pi-server-app-"))
    workspaces.push(workspace)
    const sessionId = "sess-no-plan"
    const sessionRoot = join(workspace, "sessions", sessionId)
    await mkdir(sessionRoot, { recursive: true })
    // 不创建 plan.yaml

    const events: Array<{ name: string; data: unknown }> = []
    const io = {
      to: vi.fn(() => ({
        emit(name: string, data: unknown) {
          events.push({ name, data })
        },
      })),
    }

    await handleSessionManagerEvent({
      io: io as never,
      bridges: new Map(),
      phaseBySession: new Map(),
      sessionManager: { getSessionFileRoot: () => sessionRoot },
      event: { type: "planning:phase", sessionId, phase: "executing" },
    })

    const taskSynced = events.find((e) => e.name === "task:synced")
    expect(taskSynced).toBeDefined()
    expect((taskSynced!.data as { tasks: unknown[] }).tasks).toEqual([])
  })

  it("emits empty tasks when plan.yaml has invalid YAML", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "pi-server-app-"))
    workspaces.push(workspace)
    const sessionId = "sess-bad-yaml"
    const sessionRoot = join(workspace, "sessions", sessionId)
    await mkdir(sessionRoot, { recursive: true })
    await writeFile(join(sessionRoot, "plan.yaml"), "{{{{invalid yaml", "utf8")

    const events: Array<{ name: string; data: unknown }> = []
    const io = {
      to: vi.fn(() => ({
        emit(name: string, data: unknown) {
          events.push({ name, data })
        },
      })),
    }

    await handleSessionManagerEvent({
      io: io as never,
      bridges: new Map(),
      phaseBySession: new Map(),
      sessionManager: { getSessionFileRoot: () => sessionRoot },
      event: { type: "planning:phase", sessionId, phase: "executing" },
    })

    const taskSynced = events.find((e) => e.name === "task:synced")
    expect(taskSynced).toBeDefined()
    expect((taskSynced!.data as { tasks: unknown[] }).tasks).toEqual([])
  })

  it("does not emit task:synced when entering planning phase", async () => {
    const events: Array<{ name: string; data: unknown }> = []
    const io = {
      to: vi.fn(() => ({
        emit(name: string, data: unknown) {
          events.push({ name, data })
        },
      })),
    }

    await handleSessionManagerEvent({
      io: io as never,
      bridges: new Map(),
      phaseBySession: new Map(),
      sessionManager: { getSessionFileRoot: () => "/tmp" },
      event: { type: "planning:phase", sessionId: "s1", phase: "planning" },
    })

    expect(events.map((e) => e.name)).toEqual(["planning:enter"])
    expect(events.find((e) => e.name === "task:synced")).toBeUndefined()
  })
})
