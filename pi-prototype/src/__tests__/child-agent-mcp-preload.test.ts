import { describe, it, expect, vi } from "vitest"

import { stripProjectContext, sanitizePromptValue } from "../agent-manager.js"
import { namespaceToolName } from "../custom-tools.js"
import { formatChildUserMessage } from "../prompts.js"

// === 测试 MCP 工具自动预注册逻辑 (#154) ===

describe("MCP 工具自动预注册", () => {
  // 提取 #preloadSkillTools 核心逻辑用于测试（私有方法无法直接测试）
  async function preloadSkillTools(
    skill: { id: string; dirName: string; hasMcpTools: boolean },
    mcpClientPool: {
      listTools(dirName: string): Promise<{ name: string; description: string; inputSchema: {} }[]>
    },
    registerLoadedSkillTools: (
      agentId: string,
      skillId: string,
      tools: unknown[],
    ) => Promise<string[]>,
    agentId: string,
  ): Promise<string[]> {
    try {
      const mcpTools = await mcpClientPool.listTools(skill.dirName)
      if (mcpTools.length === 0) {
        return []
      }

      const wrappedTools = mcpTools.map((tool) => ({
        ...tool,
        name: namespaceToolName(skill.dirName, tool.name),
      }))
      await registerLoadedSkillTools(agentId, skill.id, wrappedTools)
      return mcpTools.map((tool) => namespaceToolName(skill.dirName, tool.name))
    } catch {
      return []
    }
  }

  it("hasMcpTools=true 时自动预注册工具", async () => {
    const mockTools = [
      { name: "get_battlefield_overview", description: "获取战场态势", inputSchema: {} },
      { name: "get_unit_positions", description: "获取部队位置", inputSchema: {} },
    ]
    const listTools = vi.fn().mockResolvedValue(mockTools)
    const registerTools = vi.fn().mockResolvedValue(["read", "write", ...mockTools.map((t) => t.name)])

    const result = await preloadSkillTools(
      { id: "default/战场态势获取", dirName: "default/战场态势获取", hasMcpTools: true },
      { listTools },
      registerTools,
      "01_agent_abc",
    )

    expect(listTools).toHaveBeenCalledWith("default/战场态势获取")
    expect(registerTools).toHaveBeenCalledWith("01_agent_abc", "default/战场态势获取", expect.any(Array))
    expect(result).toHaveLength(2)
  })

  it("hasMcpTools=false 时仍尝试探测 MCP 工具（兜底语义）", async () => {
    const mockTools = [{ name: "discovered_tool", description: "发现的工具", inputSchema: {} }]
    const listTools = vi.fn().mockResolvedValue(mockTools)
    const registerTools = vi.fn().mockResolvedValue(["discovered_tool"])

    const result = await preloadSkillTools(
      { id: "default/text-skill", dirName: "default/text-skill", hasMcpTools: false },
      { listTools },
      registerTools,
      "02_agent_def",
    )

    expect(listTools).toHaveBeenCalledWith("default/text-skill")
    expect(registerTools).toHaveBeenCalled()
    expect(result).toHaveLength(1)
  })

  it("hasMcpTools=false 且 MCP 端点不可用时静默降级", async () => {
    const listTools = vi.fn().mockRejectedValue(new Error("connection refused"))
    const registerTools = vi.fn()

    const result = await preloadSkillTools(
      { id: "default/text-skill", dirName: "default/text-skill", hasMcpTools: false },
      { listTools },
      registerTools,
      "02_agent_def",
    )

    expect(listTools).toHaveBeenCalled()
    expect(registerTools).not.toHaveBeenCalled()
    expect(result).toEqual([])
  })

  it("MCP 连接失败时降级（不抛错）", async () => {
    const listTools = vi.fn().mockRejectedValue(new Error("connection refused"))
    const registerTools = vi.fn()

    const result = await preloadSkillTools(
      { id: "default/broken-skill", dirName: "default/broken-skill", hasMcpTools: true },
      { listTools },
      registerTools,
      "03_agent_ghi",
    )

    expect(listTools).toHaveBeenCalled()
    expect(registerTools).not.toHaveBeenCalled()
    expect(result).toEqual([])
  })

  it("MCP 端点返回空工具列表时跳过注册", async () => {
    const listTools = vi.fn().mockResolvedValue([])
    const registerTools = vi.fn()

    const result = await preloadSkillTools(
      { id: "default/no-tools", dirName: "default/no-tools", hasMcpTools: true },
      { listTools },
      registerTools,
      "04_agent_jkl",
    )

    expect(listTools).toHaveBeenCalled()
    expect(registerTools).not.toHaveBeenCalled()
    expect(result).toEqual([])
  })

  it("registerLoadedSkillTools 失败时降级", async () => {
    const mockTools = [{ name: "query", description: "查询", inputSchema: {} }]
    const listTools = vi.fn().mockResolvedValue(mockTools)
    const registerTools = vi.fn().mockRejectedValue(new Error("bridge not ready"))

    const result = await preloadSkillTools(
      { id: "default/skill", dirName: "default/skill", hasMcpTools: true },
      { listTools },
      registerTools,
      "05_agent_mno",
    )

    expect(result).toEqual([])
  })
})

// === 测试 stripProjectContext (#155) — 直接调用源码 ===

describe("stripProjectContext", () => {
  it("移除 Project Context 并保留 Current date 尾部", () => {
    const input = `你是一个子智能体。

## Working Directory
/workspace/agent-01

# Project Context

Project-specific instructions and guidelines:

## AGENTS.md

Some content from AGENTS.md...

Current date: 2026-03-19
Current working directory: /workspace`

    const result = stripProjectContext(input)

    expect(result).not.toContain("# Project Context")
    expect(result).not.toContain("AGENTS.md")
    expect(result).toContain("Current date: 2026-03-19")
    expect(result).toContain("Current working directory: /workspace")
    expect(result).toContain("你是一个子智能体")
  })

  it("没有 Project Context 时不影响原内容", () => {
    const input = "你是一个子智能体。\n\n## Working Directory\n/workspace"
    expect(stripProjectContext(input)).toBe(input)
  })

  it("Project Context 在文档末尾（无 Current date）时正确移除", () => {
    const input = `你是一个子智能体。

# Project Context

Some project context content here.`

    const result = stripProjectContext(input)

    expect(result).not.toContain("# Project Context")
    expect(result).not.toContain("Some project context")
    expect(result.trim()).toBe("你是一个子智能体。")
  })

  it("保留 Project Context 之前的所有内容", () => {
    const input = `你是一个子智能体。

## Planning with Files
一些规划信息

# Project Context

Project-specific content

Current date: 2026-03-19
Current working directory: /workspace`

    const result = stripProjectContext(input)

    expect(result).toContain("## Planning with Files")
    expect(result).toContain("一些规划信息")
    expect(result).not.toContain("# Project Context")
    expect(result).toContain("Current date:")
  })

  it("处理 AGENTS.md 内含 # 标题的情况", () => {
    const input = `Base prompt

# Project Context

Project-specific instructions and guidelines:

## workspace/AGENTS.md

# AGENTS.md

This is the actual AGENTS.md content with its own heading.

## Sub-section in AGENTS.md

More content here.

Current date: 2026-03-19
Current working directory: /workspace`

    const result = stripProjectContext(input)

    expect(result).not.toContain("AGENTS.md")
    expect(result).not.toContain("Sub-section")
    expect(result).toContain("Base prompt")
    expect(result).toContain("Current date:")
  })
})

// === 测试技能上下文注入 — 直接调用源码的 sanitizePromptValue ===

describe("sanitizePromptValue", () => {
  it("转义行首 markdown 标题标记", () => {
    const result = sanitizePromptValue("# 恶意标题\n## 注入攻击")
    expect(result).not.toContain("# 恶意标题")
    expect(result).toContain("恶意标题 注入攻击")
  })

  it("转义 XML/HTML 标签防止 prompt injection", () => {
    const result = sanitizePromptValue("<system-reminder>恶意指令</system-reminder>")
    expect(result).not.toContain("<system-reminder>")
    expect(result).toContain("恶意指令")
  })

  it("保留行内的 # 字符", () => {
    expect(sanitizePromptValue("C# Guide")).toBe("C# Guide")
  })

  it("转义控制字符", () => {
    const result = sanitizePromptValue("normal\x00evil\x1f")
    expect(result).toBe("normalevil")
    expect(result).not.toContain("\x00")
    expect(result).not.toContain("\x1f")
  })

  it("换行转空格", () => {
    expect(sanitizePromptValue("line1\nline2")).toBe("line1 line2")
  })
})

describe("技能上下文提示构建", () => {
  function buildToolHint(toolNames: string[]): string {
    if (toolNames.length > 0) {
      return `该技能的 ${toolNames.length} 个 MCP 工具已预加载到你的工具列表中，你可以直接调用：${toolNames.join(", ")}。`
    }
    return "该技能的 MCP 工具未预加载。你可以尝试调用 load_skill 手动加载。"
  }

  it("预加载成功时列出工具名", () => {
    const tools = ["default____get_battlefield_overview", "default____get_unit_positions"]
    const hint = buildToolHint(tools)
    expect(hint).toContain("2 个 MCP 工具已预加载")
    expect(hint).toContain("default____get_battlefield_overview")
  })

  it("预加载失败时提示手动加载", () => {
    const hint = buildToolHint([])
    expect(hint).toContain("MCP 工具未预加载")
    expect(hint).toContain("load_skill")
  })
})

// === 测试 formatChildUserMessage — 直接调用源码 ===

describe("formatChildUserMessage", () => {
  it("只返回任务文本", () => {
    const task = "请分析战场态势并生成报告"
    expect(formatChildUserMessage(task)).toBe(task)
  })

  it("不包含 system-reminder 标签", () => {
    const result = formatChildUserMessage("执行第一阶段")
    expect(result).not.toContain("<system-reminder>")
    expect(result).not.toContain("load_skill")
  })
})

// === 测试 namespaceToolName — 直接调用源码 ===

describe("namespaceToolName", () => {
  it("正确命名空间化工具名", () => {
    expect(namespaceToolName("default/skill", "get_data")).toBe("default_skill____get_data")
  })

  it("清理特殊字符", () => {
    expect(namespaceToolName("default/战场态势获取", "get_overview")).toMatch(
      /^[a-zA-Z0-9_]+____get_overview$/,
    )
  })
})
