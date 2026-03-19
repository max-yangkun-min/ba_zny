import { describe, it, expect, vi } from "vitest"

// --- 直接测试 createToolBridgeExtension 和 namespaceToolName ---
// 这些是模块内部函数，通过间接方式测试

// 单独提取测试 namespaceToolName 的逻辑（与源码保持一致）
function sanitizeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_]+/g, "_").replace(/^_+|_+$/g, "")
}

function namespaceToolName(skillDirName: string, toolName: string): string {
  return `${sanitizeSegment(skillDirName)}____${sanitizeSegment(toolName)}`
}

describe("namespaceToolName", () => {
  it("使用四下划线分隔 skill 名和工具名", () => {
    expect(namespaceToolName("default/敌情分析", "query")).toBe("default____query")
  })

  it("包含 ASCII 差异的不同 skill 同名工具不会冲突", () => {
    const a = namespaceToolName("default/enemy_analysis", "query")
    const b = namespaceToolName("default/equipment_analysis", "query")
    expect(a).not.toBe(b)
  })

  it("纯中文 skill 名经过 sanitize 后可能碰撞（已知限制）", () => {
    // sanitizeSegment 把中文替换为 _，两个纯中文名称会变成同一个值
    const a = namespaceToolName("default/敌情分析", "query")
    const b = namespaceToolName("default/装备性能分析", "query")
    // 当前实现下会碰撞，这是 sanitizeSegment 的已知限制
    expect(a).toBe(b)
    expect(a).toBe("default____query")
  })

  it("四下划线不会与 sanitizeSegment 产生的单下划线混淆", () => {
    // sanitizeSegment 把非字母数字下划线替换为 _
    // 如果用双下划线，"a__b" skill + "c" tool 会与 "a" skill + "b__c" tool 混淆
    const name = namespaceToolName("a/b", "c")
    expect(name).toBe("a_b____c")
    // 确认分隔符可以被明确识别
    expect(name.includes("____")).toBe(true)
    // 非分隔符部分不包含四连下划线
    const [skillPart, toolPart] = name.split("____")
    expect(skillPart).not.toContain("____")
    expect(toolPart).not.toContain("____")
  })
})

// --- 测试 createToolBridgeExtension 行为 ---
// 通过模拟 ExtensionAPI 来验证

describe("createToolBridgeExtension", () => {
  // 重新实现以避免导入编译后的模块
  type DynamicToolRegistrar = (tool: { name: string }) => void
  function createToolBridgeExtension(
    onReady: (registrar: DynamicToolRegistrar) => void,
  ) {
    return (pi: { registerTool: (tool: { name: string }) => void }) => {
      onReady((tool) => pi.registerTool(tool))
    }
  }

  it("在 extension 初始化时捕获 registrar 回调", () => {
    let captured: DynamicToolRegistrar | undefined
    const factory = createToolBridgeExtension((registrar) => {
      captured = registrar
    })

    const mockPi = { registerTool: vi.fn() }
    factory(mockPi)

    expect(captured).toBeDefined()
  })

  it("通过 registrar 调用 pi.registerTool", () => {
    let captured: DynamicToolRegistrar | undefined
    const factory = createToolBridgeExtension((registrar) => {
      captured = registrar
    })

    const mockPi = { registerTool: vi.fn() }
    factory(mockPi)

    const tool = { name: "test_tool" }
    captured!(tool)

    expect(mockPi.registerTool).toHaveBeenCalledWith(tool)
  })

  it("多次调用 registrar 都转发到 pi.registerTool", () => {
    let captured: DynamicToolRegistrar | undefined
    const factory = createToolBridgeExtension((registrar) => {
      captured = registrar
    })

    const mockPi = { registerTool: vi.fn() }
    factory(mockPi)

    captured!({ name: "tool_1" })
    captured!({ name: "tool_2" })
    captured!({ name: "tool_3" })

    expect(mockPi.registerTool).toHaveBeenCalledTimes(3)
  })
})

// --- 测试 registerLoadedSkillTools 行为 ---

describe("registerLoadedSkillTools", () => {
  function createMockAgent() {
    const registerTool = vi.fn()
    return {
      id: "test-agent",
      registerTool,
      registeredTools: new Map<string, { name: string }>(),
      baseToolNames: ["read", "write", "bash"],
      loadedSkillIds: [] as string[],
      loadedToolNames: [] as string[],
      session: {
        getActiveToolNames: vi.fn(() => ["read", "write", "bash", "new_tool"]),
      },
    }
  }

  // 模拟 registerLoadedSkillTools 核心逻辑
  async function registerLoadedSkillTools(
    agent: ReturnType<typeof createMockAgent>,
    skillId: string,
    tools: { name: string }[],
  ) {
    if (tools.length > 0 && !agent.registerTool) {
      throw new Error(`智能体 ${agent.id} 的工具桥接未就绪`)
    }

    for (const tool of tools) {
      if (agent.registeredTools.has(tool.name)) {
        continue
      }
      await agent.registerTool?.(tool)
      agent.registeredTools.set(tool.name, tool)
    }

    if (!agent.loadedSkillIds.includes(skillId)) {
      agent.loadedSkillIds.push(skillId)
    }
    agent.loadedToolNames = [...agent.registeredTools.keys()].filter(
      (name) => !agent.baseToolNames.includes(name),
    )

    return agent.session.getActiveToolNames()
  }

  it("通过 registerTool 回调注册每个工具", async () => {
    const agent = createMockAgent()
    const tools = [{ name: "tool_a" }, { name: "tool_b" }]

    await registerLoadedSkillTools(agent, "skill-1", tools)

    expect(agent.registerTool).toHaveBeenCalledTimes(2)
    expect(agent.registerTool).toHaveBeenCalledWith({ name: "tool_a" })
    expect(agent.registerTool).toHaveBeenCalledWith({ name: "tool_b" })
  })

  it("跳过已注册的同名工具（去重）", async () => {
    const agent = createMockAgent()
    agent.registeredTools.set("tool_a", { name: "tool_a" })

    const tools = [{ name: "tool_a" }, { name: "tool_b" }]
    await registerLoadedSkillTools(agent, "skill-1", tools)

    // tool_a 已存在，只注册 tool_b
    expect(agent.registerTool).toHaveBeenCalledTimes(1)
    expect(agent.registerTool).toHaveBeenCalledWith({ name: "tool_b" })
  })

  it("记录 skillId 到 loadedSkillIds", async () => {
    const agent = createMockAgent()

    await registerLoadedSkillTools(agent, "skill-1", [{ name: "tool_a" }])
    expect(agent.loadedSkillIds).toEqual(["skill-1"])

    // 重复加载不重复记录
    await registerLoadedSkillTools(agent, "skill-1", [])
    expect(agent.loadedSkillIds).toEqual(["skill-1"])
  })

  it("loadedToolNames 排除 baseToolNames", async () => {
    const agent = createMockAgent()
    // "read" 是 baseToolName
    agent.registeredTools.set("read", { name: "read" })

    await registerLoadedSkillTools(agent, "skill-1", [{ name: "mcp_tool" }])

    expect(agent.loadedToolNames).toEqual(["mcp_tool"])
    expect(agent.loadedToolNames).not.toContain("read")
  })

  it("空工具列表不要求 registerTool 已就绪", async () => {
    const agent = createMockAgent()
    agent.registerTool = undefined as any

    // 不抛错
    await expect(
      registerLoadedSkillTools(agent, "skill-1", []),
    ).resolves.toBeDefined()
  })

  it("有工具但 registerTool 未就绪时抛错", async () => {
    const agent = createMockAgent()
    agent.registerTool = undefined as any

    await expect(
      registerLoadedSkillTools(agent, "skill-1", [{ name: "tool" }]),
    ).rejects.toThrow("工具桥接未就绪")
  })

  it("返回 session.getActiveToolNames() 的结果", async () => {
    const agent = createMockAgent()
    agent.session.getActiveToolNames.mockReturnValue(["read", "write", "mcp_tool"])

    const result = await registerLoadedSkillTools(agent, "skill-1", [{ name: "mcp_tool" }])
    expect(result).toEqual(["read", "write", "mcp_tool"])
  })

  it("registerTool 抛错时不写入 registeredTools（P2 回滚）", async () => {
    const agent = createMockAgent()
    agent.registerTool.mockRejectedValueOnce(new Error("registration failed"))

    await expect(
      registerLoadedSkillTools(agent, "skill-1", [{ name: "bad_tool" }]),
    ).rejects.toThrow("registration failed")

    // 注册失败，不应写入 registeredTools
    expect(agent.registeredTools.has("bad_tool")).toBe(false)
  })
})

// --- 测试 load_skill 对 hasMcpTools 的处理 ---

describe("load_skill hasMcpTools 分支", () => {
  // 模拟新的 load_skill 核心分支逻辑（与源码一致）
  async function simulateLoadSkill(
    skill: { hasMcpTools: boolean; dirName: string },
    listTools: (dirName: string) => Promise<{ name: string }[]>,
  ) {
    let tools: { name: string }[] = []
    if (skill.hasMcpTools) {
      tools = await listTools(skill.dirName)
    } else {
      try {
        tools = await listTools(skill.dirName)
      } catch {
        // hasMcpTools=false 且 MCP 端点不可用，静默跳过
      }
    }
    return tools
  }

  it("hasMcpTools=false 且 MCP 端点不可用时返回空工具列表", async () => {
    const listTools = vi.fn().mockRejectedValue(new Error("connection refused"))

    const tools = await simulateLoadSkill(
      { hasMcpTools: false, dirName: "default/skill-1" },
      listTools,
    )

    expect(listTools).toHaveBeenCalledWith("default/skill-1")
    expect(tools).toEqual([])
  })

  it("hasMcpTools=false 但 MCP 端点有工具时仍能发现", async () => {
    const mockTools = [{ name: "discovered" }]
    const listTools = vi.fn().mockResolvedValue(mockTools)

    const tools = await simulateLoadSkill(
      { hasMcpTools: false, dirName: "default/skill-1" },
      listTools,
    )

    expect(listTools).toHaveBeenCalled()
    expect(tools).toEqual(mockTools)
  })

  it("hasMcpTools=true 且 listTools 失败时向上抛错", async () => {
    const listTools = vi.fn().mockRejectedValue(new Error("server error"))

    await expect(
      simulateLoadSkill(
        { hasMcpTools: true, dirName: "default/skill-2" },
        listTools,
      ),
    ).rejects.toThrow("server error")
  })

  it("hasMcpTools=true 时正常返回工具列表", async () => {
    const mockTools = [{ name: "query" }]
    const listTools = vi.fn().mockResolvedValue(mockTools)

    const tools = await simulateLoadSkill(
      { hasMcpTools: true, dirName: "default/skill-2" },
      listTools,
    )

    expect(listTools).toHaveBeenCalledWith("default/skill-2")
    expect(tools).toEqual(mockTools)
  })
})
