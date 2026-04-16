# Pi Prototype 技术设计

## 1. 架构总览

```
┌─────────────────────────────────────────────────────────┐
│                        TUI                              │
│  (终端交互：任务输入、进度展示、智能体状态)                    │
└────────────────────────┬────────────────────────────────┘
                         │
┌────────────────────────▼────────────────────────────────┐
│                  Agent Manager                          │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐   │
│  │ Root Agent   │  │ Child Agent  │  │ Child Agent  │   │
│  │ (AgentSession)│  │ (AgentSession)│ │ (AgentSession)│  │
│  └──────┬───────┘  └──────┬───────┘  └──────┬───────┘   │
│         │                 │                 │           │
│  ┌──────▼─────────────────▼─────────────────▼───────┐   │
│  │           Shared Workspace (文件系统)              │   │
│  │  plan.yaml / tasks.md / progress.md / findings.md │   │
│  └──────────────────────────────────────────────────┘   │
│                                                         │
│  ┌──────────────────────┐  ┌────────────────────────┐   │
│  │  MCP Client           │  │  Skill Registry Client │   │
│  │  (@modelcontextprotocol│  │  (REST API)            │   │
│  │   /sdk)                │  │                        │   │
│  └────────┬──────────────┘  └──────────┬─────────────┘   │
└───────────┼─────────────────────────┼───────────────────┘
            │                         │
            ▼                         ▼
   Skill Registry (Python, localhost:8010)
```

## 2. 目录结构

```
pi-prototype/
├── package.json
├── tsconfig.json
├── src/
│   ├── index.ts                 # TUI 入口
│   ├── agent-manager.ts         # 智能体生命周期管理
│   ├── mcp-client.ts            # MCP 客户端 (基于 @modelcontextprotocol/sdk)
│   ├── skill-client.ts          # Skill Registry REST 客户端
│   ├── skill-tree.ts            # 技能树构建
│   ├── custom-tools.ts          # 自定义工具定义 (spawn_agent, load_skill 等)
│   ├── langfuse.ts              # Langfuse 可观测性 extension
│   ├── prompts.ts               # 系统提示词模板
│   ├── types.ts                 # 共享类型定义
│   └── tui/
│       ├── app.ts               # TUI 主界面
│       ├── progress-view.ts     # 进度展示组件
│       └── log-view.ts          # 日志展示组件
└── workspace/                   # 运行时工作区（gitignore）
```

## 3. 核心模块设计

### 3.1 Agent Manager

Agent Manager 负责创建、管理和销毁 AgentSession 实例。

```typescript
interface AgentInfo {
  id: string
  session: AgentSession
  parentId: string | null           // null 表示根智能体
  skillId: string | null            // 关联的技能 ID
  workDir: string                   // 工作目录 (workspace/子目录)
  status: "idle" | "running" | "completed" | "failed"
  task: string                      // 任务描述
  createdAt: Date
}

class AgentManager {
  private agents: Map<string, AgentInfo>
  private workspace: string

  // 创建根智能体
  async createRootAgent(task: string): Promise<AgentInfo>

  // 创建子智能体（由根智能体的 spawn_agent 工具触发）
  async createChildAgent(opts: {
    parentId: string
    skillId: string
    task: string
    blocking: boolean
  }): Promise<AgentInfo>

  // 查询智能体状态（读取其 progress.md / findings.md）
  getAgentStatus(agentId: string): AgentStatus

  // 列出所有智能体
  listAgents(): AgentInfo[]

  // 终止智能体
  async abortAgent(agentId: string): Promise<void>

  // 清理已完成的智能体
  dispose(): void
}
```

**AgentSession 创建方式**：

```typescript
import {
  createAgentSession,
  createCodingTools,
  SessionManager,
} from "@mariozechner/pi-coding-agent"

async function createAgent(workDir: string, systemPrompt: string): Promise<AgentSession> {
  const { session } = await createAgentSession({
    cwd: workDir,
    tools: createCodingTools(workDir),
    customTools: [spawnAgentTool, searchSkillsTool, getSkillContentTool, loadSkillTool, startBackgroundTool, checkBackgroundTool],
    sessionManager: SessionManager.inMemory(),
    // model 和 API key 通过环境变量或 authStorage 配置
  })
  return session
}
```

### 3.2 MCP Client

基于 `@modelcontextprotocol/sdk` 官方 SDK 实现，无需手动构造 HTTP 请求。

```typescript
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"

class McpClientPool {
  private clients: Map<string, Client>
  private pending: Map<string, Promise<Client>>  // 并发保护
  private registryUrl: string              // "http://localhost:8010"

  // 懒初始化：首次访问某 skill 时自动连接（带并发保护）
  async getClient(skillDirName: string): Promise<Client> {
    if (this.clients.has(skillDirName)) {
      return this.clients.get(skillDirName)!
    }
    // 防止并行首次访问同一 skill 创建多个连接
    if (!this.pending.has(skillDirName)) {
      this.pending.set(skillDirName, this.connect(skillDirName))
    }
    return this.pending.get(skillDirName)!
  }

  private async connect(skillDirName: string): Promise<Client> {
    try {
      const transport = new StreamableHTTPClientTransport(
        new URL(`/skills/${skillDirName}/mcp`, this.registryUrl)
      )
      const client = new Client({ name: "pi-prototype", version: "0.1.0" })
      await client.connect(transport)
      this.clients.set(skillDirName, client)
      return client
    } finally {
      this.pending.delete(skillDirName)
    }
  }

  // 发现工具
  async listTools(skillDirName: string): Promise<Tool[]> {
    const client = await this.getClient(skillDirName)
    const { tools } = await client.listTools()
    return tools
  }

  // 调用工具
  async callTool(skillDirName: string, toolName: string, args: object): Promise<string> {
    const client = await this.getClient(skillDirName)
    const result = await client.callTool({ name: toolName, arguments: args })
    return result.content.map(c => c.type === "text" ? c.text : "").join("")
  }

  async closeAll(): Promise<void> {
    for (const client of this.clients.values()) {
      await client.close()
    }
    this.clients.clear()
  }
}
```

**懒加载策略**：MCP 连接按 skill 维度懒初始化。第一次调用某个 skill 的工具时才建立连接，之后复用。

### 3.3 Skill Registry Client

REST 客户端，封装 Skill Registry 的 HTTP API。

```typescript
interface SkillMetadata {
  id: string
  name: string
  description: string
  dirName: string               // 用于 MCP 端点路径
  hasMcpTools: boolean
}

class SkillClient {
  private baseUrl: string       // "http://localhost:8010"

  async search(query: string): Promise<SkillMetadata[]>
  async getContent(skillId: string): Promise<string>  // SKILL.md 正文
  async list(): Promise<SkillMetadata[]>
}
```

### 3.4 技能树构建

移植现有 Python `build_skill_tree()` 逻辑到 TypeScript（内部模块，不直接暴露给智能体）。

```typescript
// 解析 SKILL.md 中的 [[name]] 引用
function extractRefs(body: string): string[]

// 递归构建技能树（被 get_skill_content 工具内部调用）
async function buildSkillTree(
  skillClient: SkillClient,
  skillName: string,
  maxDepth?: number,            // 默认 6
): Promise<SkillTreeResult>

interface SkillTreeResult {
  tree: string                   // 格式化的树文本
  nodes: SkillTreeNode[]         // 结构化的节点列表
}

interface SkillTreeNode {
  numbering: string              // "1.1.2"
  name: string
  description: string
  hasMcpTools: boolean
  children: SkillTreeNode[]
}
```

### 3.5 自定义工具定义

使用 pi-mono 的 `ToolDefinition` 接口定义，通过 `customTools` 参数注入 AgentSession。

```typescript
import { Type, type Static } from "@sinclair/typebox"
import type { ToolDefinition } from "@mariozechner/pi-coding-agent"

// ─── spawn_agent ───
const spawnAgentTool: ToolDefinition = {
  name: "spawn_agent",
  label: "派发子智能体",
  description: `创建并启动一个子智能体执行特定任务。
子智能体会在指定的工作目录下产出以下文件：
- progress.md: 执行进度
- findings.md: 发现与中间产出
- result.md: 最终结果
- error.json: 错误信息（如果失败）

blocking=true 时，等待子智能体完成后返回 result.md 内容。
blocking=false 时，立即返回 agent_id 和工作目录路径，可直接 Read 子目录下的 progress.md 查看进度。`,
  parameters: Type.Object({
    skill_id: Type.String({ description: "技能 ID，用于获取 SKILL.md 作为子智能体的上下文" }),
    task: Type.String({ description: "分配给子智能体的具体任务描述" }),
    output_dir: Type.String({ description: "子智能体的工作目录名（相对于 workspace）" }),
    blocking: Type.Boolean({ description: "true=同步等待完成；false=异步立即返回", default: true }),
    timeout_minutes: Type.Optional(Type.Number({ description: "blocking 模式的超时时间（分钟），默认 30", default: 30 })),
  }),
  async execute(toolCallId, params, signal, onUpdate, ctx) {
    // AgentManager.createChildAgent(...)
    // blocking 模式：传递 signal (AbortSignal) 给子智能体，父级取消时自动终止子智能体
    // 超时处理：AbortSignal.timeout(params.timeout_minutes * 60_000) 合并到 signal
    // 子智能体完成后：读取 result.md 返回内容；如果无 result.md 返回 error 信息
  },
}

// check_agent 不需要专门工具 — 智能体通过内置 Read 工具直接读取子智能体工作目录下的
// progress.md / findings.md / result.md / error.json 即可

// ─── search_skills ───
const searchSkillsTool: ToolDefinition = {
  name: "search_skills",
  label: "搜索技能",
  description: "在 Skill Registry 中搜索相关技能。返回匹配的技能列表（名称、描述、是否有 MCP 工具）。",
  parameters: Type.Object({
    query: Type.String({ description: "搜索关键词" }),
  }),
  async execute(toolCallId, params, signal, onUpdate, ctx) {
    // SkillClient.search(params.query)
  },
}

// ─── get_skill_content ───
// 返回 SKILL.md 内容 + 技能树 + 技能树节点（与现有 blade-agent 行为一致）
const getSkillContentTool: ToolDefinition = {
  name: "get_skill_content",
  label: "获取技能内容",
  description: "获取指定技能的 SKILL.md 完整内容，自动包含技能树和子技能节点信息。",
  parameters: Type.Object({
    skill_id: Type.String({ description: "技能 ID" }),
  }),
  async execute(toolCallId, params, signal, onUpdate, ctx) {
    // 1. SkillClient.getContent(params.skill_id) → SKILL.md 正文
    // 2. buildSkillTree(params.skill_id) → 技能树 + 节点列表
    // 3. 返回: { content, skill_tree, skill_tree_nodes }
  },
}

// ─── load_skill ───
// 核心工具：加载技能后，其 MCP 工具的 schema 被注入当前智能体的工具集
const loadSkillTool: ToolDefinition = {
  name: "load_skill",
  label: "加载技能",
  description: `加载指定技能并将其 MCP 工具注入当前可用工具集。
加载后，技能的 MCP 工具可以像普通工具一样直接调用，无需通过 call_mcp_tool。
返回已加载的工具列表（名称 + 描述 + 参数 schema）。`,
  parameters: Type.Object({
    skill_id: Type.String({ description: "技能 ID" }),
  }),
  async execute(toolCallId, params, signal, onUpdate, ctx) {
    // 1. 确定 skill_dir_name
    // 2. McpClientPool.listTools(skill_dir_name) → 获取 MCP 工具列表
    // 3. 为每个 MCP 工具创建 ToolDefinition wrapper:
    //    - name: `{skill_prefix}_{tool_name}` (避免命名冲突)
    //    - parameters: 从 MCP tool schema 转换为 TypeBox schema
    //    - execute: 代理到 McpClientPool.callTool()
    // 4. 动态注册工具：
    //    - pi.setActiveTools() 只能切换已注册的工具，不能动态添加新工具
    //    - 方案 A：通过 pi.registerTool()（extension API）在 extension 初始化时预注册
    //    - 方案 B：将 load_skill 结果仅作为信息返回（工具列表 + schema），
    //      智能体通过通用的 call_mcp_tool 式 wrapper 调用
    //    - 需要在实现时验证 pi-mono 是否支持运行时动态注册工具
    // 5. 返回已加载的工具列表
  },
}
```

**load_skill 的工具注入机制**：

```typescript
// MCP 工具 → pi-mono ToolDefinition 的转换
function mcpToolToDefinition(
  skillDirName: string,
  mcpTool: McpToolInfo,
  pool: McpClientPool,
): ToolDefinition {
  return {
    name: `${skillDirName}__${mcpTool.name}`,   // 命名空间隔离
    label: mcpTool.name,
    description: mcpTool.description,
    parameters: jsonSchemaToTypeBox(mcpTool.inputSchema),  // JSON Schema → TypeBox 转换
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const result = await pool.callTool(skillDirName, mcpTool.name, params)
      return { content: [{ type: "text", text: result }], details: {} }
    },
  }
}
```

### 3.6 系统提示词（Planning with Files）

子智能体的核心行为通过系统提示词定义（类似 SKILL.md），hooks 仅作兜底。

```typescript
// 根智能体
const ROOT_AGENT_PROMPT = `你是一个多智能体编排系统的根智能体。

## 工作区
所有文件操作在 {workspace} 下。

## 子智能体管理
- 使用 spawn_agent 创建子智能体，每个子智能体在各自子目录工作
- 异步 spawn 后，直接 Read 子智能体目录下的 progress.md 即可了解进度
- 子智能体完成后会写 result.md，失败时写 error.json

## 记忆
你的记忆存储在 .memory/{userId}/ 下：
- MEMORY.md 是索引文件
- 每条记忆是一个独立 .md 文件
- 直接用 Read/Write 工具读写记忆文件`

// 子智能体 — Planning with Files 风格
function makeChildAgentPrompt(task: string, skillContent: string, workDir: string): string {
  return `你的任务：${task}

## 技能参考
${skillContent}

## Planning with Files

你的工作目录是 ${workDir}。你必须在工作过程中维护以下文件：

### progress.md（必须持续更新）
每完成一个步骤或有重要进展时，立即更新此文件。格式：

\`\`\`markdown
## 当前状态
- 已完成: ...
- 进行中: ...
- 待开始: ...

## 最近更新
- [时间] 完成了 xxx
\`\`\`

### findings.md（持续追加）
记录你的发现、分析结果和中间产出。每有新发现就追加写入。

### result.md（完成时写入）
任务完成后，写入最终结果的结构化摘要。这是上级智能体和用户了解你工作成果的主要方式。

### error.json（失败时写入）
如果遇到无法解决的错误：
\`\`\`json
{ "type": "错误类型", "message": "描述", "context": "上下文", "timestamp": "ISO时间戳", "recoverable": false }
\`\`\`

### artifacts/（附件）
非文本产出放在此目录下。

## 重要
- progress.md 是你与上级智能体沟通进度的唯一渠道，务必保持更新
- 如果你的任务足够复杂，你也可以使用 spawn_agent 创建自己的子智能体`
}
```

### 3.7 子智能体 Hooks（兜底机制）

hooks 不替代提示词约定，只在智能体"忘记"更新文件时进行提醒。

```typescript
function createChildAgentExtension(workDir: string): ExtensionFactory {
  return (pi) => {
    // 兜底：每轮结束检查是否更新了 progress.md
    pi.on("turn_end", async (event, ctx) => {
      const wroteProgress = event.toolCalls?.some(
        tc => tc.name === "write" && tc.params?.path?.endsWith("progress.md")
      )
      if (!wroteProgress) {
        pi.sendMessage({
          customType: "progress_reminder",
          content: "请更新 progress.md 以反映当前进度。",
          display: false,
        }, { deliverAs: "followUp" })
      }
    })

    // 兜底：结束时确保有 result.md 或 error.json
    pi.on("agent_end", async (event, ctx) => {
      const hasResult = await fileExists(join(workDir, "result.md"))
      const hasError = await fileExists(join(workDir, "error.json"))
      if (!hasResult && !hasError) {
        pi.sendMessage({
          customType: "completion_reminder",
          content: "任务已结束但未产出 result.md。请写入最终结果摘要。",
          display: false,
        }, { deliverAs: "followUp" })
      }
    })
  }
}
```

### 3.8 spawn_agent ID 规则

每次 spawn 子智能体时生成唯一 ID，避免同一 skill 多次 spawn 时无法区分：

```typescript
// ID 格式：{index}_{skill简称}_{4位随机hex}
// 示例：01_态势分析_a3f2, 02_方案拟制_7b1c
function generateAgentId(index: number, skillName: string): string {
  const prefix = String(index).padStart(2, "0")
  const suffix = crypto.randomBytes(2).toString("hex")
  const shortName = skillName.replace(/^_/, "").slice(0, 10)
  return `${prefix}_${shortName}_${suffix}`
}
```

## 4. TUI 设计

TUI 复用 pi-mono 的 `@mariozechner/pi-tui` 库（差分渲染的终端 UI 框架），与 pi coding agent 的交互体验保持一致。

### 4.1 界面布局

```
┌─────────────────────────────────────────────────┐
│ Pi Prototype — _通用作战筹划                      │
├─────────────────────────────────────────────────┤
│ 智能体树                                         │
│ ├── root (running) ██████░░░░ 60%               │
│ │   ├── 1_态势分析 (completed) ██████████ 100%   │
│ │   │   ├── 1.1_敌情 (completed) ██████████     │
│ │   │   └── 1.2_我情 (completed) ██████████     │
│ │   ├── 2_任务分析 (running) ████░░░░░░ 40%     │
│ │   └── 3_方案拟制 (idle) ░░░░░░░░░░            │
├─────────────────────────────────────────────────┤
│ [选中: 2_任务分析] progress.md:                   │
│ ## 当前状态                                      │
│ - 已完成: 任务要素提取                             │
│ - 进行中: 任务约束分析                             │
│ - 待开始: 任务分解                                │
├─────────────────────────────────────────────────┤
│ 实时日志 (root agent)                            │
│ > 正在等待 2_任务分析 完成...                      │
│ > 子智能体 1.2_我情 已完成，结果已写入 result.md    │
└─────────────────────────────────────────────────┘
```

### 4.2 交互功能

使用 `/command` 斜线命令交互，避免快捷键误触：

- `/agents` — 列出所有智能体及状态
- `/agent <id>` — 查看指定智能体的详细输出（progress.md / findings.md / result.md / agent.log）
- `/abort <id>` — 终止指定智能体
- `/plan` — 查看当前 plan.yaml 的步骤状态
- `/bg` — 列出后台任务
- `/bg <id>` — 查看后台任务的 stdout/stderr 输出
- `/memory` — 查看当前用户的长期记忆

### 4.3 进度轮询

TUI 以固定间隔（如 2 秒）轮询所有活跃智能体的工作目录：

```typescript
class ProgressWatcher {
  private interval: NodeJS.Timeout

  start(agents: AgentInfo[], onUpdate: (agentId: string, status: AgentStatus) => void): void {
    this.interval = setInterval(async () => {
      for (const agent of agents) {
        if (agent.status === "running") {
          const progress = await readFile(join(agent.workDir, "progress.md")).catch(() => "")
          const findings = await readFile(join(agent.workDir, "findings.md")).catch(() => "")
          const error = await readFile(join(agent.workDir, "error.json")).catch(() => null)
          onUpdate(agent.id, { progress, findings, error })
        }
      }
    }, 2000)
  }

  stop(): void {
    clearInterval(this.interval)
  }
}
```

也可以用 `fs.watch` 监听文件变化替代轮询，但轮询实现更简单且足够用于原型验证。

## 5. 执行流程

### 5.1 端到端流程

```
用户输入任务
    │
    ▼
Agent Manager 创建根智能体
    │
    ▼
根智能体分析任务
    ├── search_skills("作战筹划") → 找到 _通用作战筹划
    ├── get_skill_content("_通用作战筹划", include_tree=true) → 获取技能树
    └── Write plan.yaml → 制定计划
    │
    ▼
根智能体按计划 spawn 子智能体
    ├── spawn_agent(skill="态势分析", task="...", dir="1_态势分析", blocking=false)
    │   └── 子智能体 A 开始工作
    │       ├── 更新 progress.md
    │       ├── 可能 spawn 孙智能体 (1.1_敌情, 1.2_我情)
    │       └── 写 result.md
    │
    ├── （等待 A 完成后）
    ├── spawn_agent(skill="任务分析", task="...", dir="2_任务分析", blocking=true)
    │   └── 子智能体 B 阻塞执行
    │
    └── ... 继续后续步骤
    │
    ▼
根智能体汇总所有 result.md → 写 final_report.md
    │
    ▼
TUI 显示完成状态
```

### 5.2 MCP 工具的加载与调用

智能体通过 `load_skill` 将技能的 MCP 工具注入自己的工具集，之后像普通工具一样直接调用：

```
智能体执行任务
    │
    ├── load_skill(skill_id="敌情分析")
    │   ├── McpClientPool 懒初始化连接 (StreamableHTTP)
    │   ├── client.listTools() → 发现 [query_intel_db, analyze_threats, ...]
    │   ├── 为每个 MCP 工具生成 ToolDefinition wrapper
    │   └── 注入当前智能体工具集 → 返回可用工具列表
    │
    ├── 直接调用工具（已注入，无需 call_mcp_tool）
    ├── 敌情分析__query_intel_db(args={...})
    │   └── 代理到 McpClientPool.callTool() → 返回结果
    │
    └── 继续执行
```

## 6. LLM 配置

pi-mono 通过 `@mariozechner/pi-ai` 支持多种 LLM 提供商。对于本项目：

- **提供商**：OpenRouter（通过 Helicone 代理）
- **模型**：MiniMax M2.5
- **配置方式**：环境变量

```bash
# .env
OPENROUTER_API_KEY=sk-or-...
# 或通过 Helicone 代理
OPENAI_API_KEY=sk-or-...
OPENAI_BASE_URL=https://oai.helicone.ai/v1
```

也可以通过 `createAgentSession` 的 `model` 参数显式指定：

```typescript
// 需要确认 pi-mono 中 OpenRouter/MiniMax 的 model ID 格式
const { session } = await createAgentSession({
  model: someModel,  // TODO: 确认具体配置方式
})
```

## 7. 错误处理

### 7.1 子智能体失败

```typescript
// error.json 结构
interface AgentError {
  type: "llm_error" | "tool_error" | "timeout" | "unknown"
  message: string
  context: string
  timestamp: string
  recoverable: boolean
}
```

上级智能体通过 Read 工具读取 `error.json` 发现错误后，自行决策：
- **重试**：再次 `spawn_agent` 同样的任务
- **跳过**：标记为失败，继续后续任务
- **升级**：将错误信息返回给更上级的智能体或用户

### 7.2 LLM 错误

AgentSession 内置 auto-retry 机制，处理瞬时的 API 错误。

### 7.3 MCP 连接错误

McpClient 在连接失败时返回错误文本，由调用方（智能体）决定是否重试。

## 8. Langfuse 可观测性

通过 pi-mono 的 extension hooks 采集 LLM 请求和工具调用数据，发送到 Langfuse。

### 8.1 Trace 层级结构

```
Trace (根智能体会话)
├── Generation (LLM 请求 1: 分析任务)
├── Span (tool: search_skills)
├── Generation (LLM 请求 2: 制定计划)
├── Span (tool: spawn_agent → 子智能体 A)
│   └── Trace (子智能体 A) ← 嵌套 trace
│       ├── Generation (LLM 请求)
│       ├── Span (tool: write progress.md)
│       └── Generation (LLM 请求)
├── Span (tool: spawn_agent → 子智能体 B)
│   └── Trace (子智能体 B)
└── Generation (LLM 请求 N: 汇总结果)
```

### 8.2 实现方式

```typescript
import Langfuse from "langfuse"

const langfuse = new Langfuse({
  secretKey: process.env.LANGFUSE_SECRET_KEY,
  publicKey: process.env.LANGFUSE_PUBLIC_KEY,
  baseUrl: process.env.LANGFUSE_BASEURL,
})

function createLangfuseExtension(agentId: string, parentTraceId?: string): ExtensionFactory {
  return (pi) => {
    // 每个智能体创建独立 trace；子智能体通过 metadata 关联父 trace
    // 注意：LangfuseTraceClient 没有 .trace() 方法，子 trace 通过 langfuse.trace() 创建
    const trace = langfuse.trace({
      name: agentId,
      sessionId: sessionId,
      metadata: parentTraceId ? { parentTraceId } : undefined,
    })

    // 用 Map 存储 tool span，避免污染 event 对象（event 是只读的）
    const toolSpans = new Map<string, ReturnType<typeof trace.span>>()
    let currentGeneration: ReturnType<typeof trace.generation> | null = null

    // ─── LLM 请求：通过 context event 获取模型信息 ───
    // 注意：before_provider_request 的 event 字段需要实际调试确认
    // pi-mono 的事件类型可能与设计假设不同，实现时需要根据实际 event 结构调整
    pi.on("message_start", (event, ctx) => {
      currentGeneration = trace.generation({
        name: "llm-call",
        model: ctx.model?.id,
        // input 在 message_end 时补充（message_start 时可能还没有完整输入）
      })
    })

    pi.on("message_end", (event, ctx) => {
      if (currentGeneration) {
        currentGeneration.end({
          output: event.assistantMessageEvent?.text,
          // usage 可能不在 event 上，需要实现时确认实际字段
          // 降级处理：无 usage 时不报错
        })
        currentGeneration = null
      }
    })

    // ─── 工具调用 ───
    pi.on("tool_execution_start", (event, ctx) => {
      const span = trace.span({
        name: `tool:${event.toolName}`,
        input: { toolCallId: event.toolCallId },
      })
      toolSpans.set(event.toolCallId, span)
    })

    pi.on("tool_execution_end", (event, ctx) => {
      const span = toolSpans.get(event.toolCallId)
      if (span) {
        span.end({ output: event.result })
        toolSpans.delete(event.toolCallId)
      }
    })

    // ─── 会话结束时 flush ───
    pi.on("session_shutdown", async () => {
      await langfuse.flushAsync()
    })
  }
}

// 注意事项（Codex Review 发现）：
// - pi-mono 的事件对象字段需要实际调试确认，设计中的字段名是推测
// - Langfuse trace 嵌套通过 metadata.parentTraceId 实现（非 SDK 原生支持）
// - 无 usage 数据时应降级而非报错
```

### 8.3 Agent Manager 集成

创建子智能体时传递父 trace，形成嵌套关系：

```typescript
class AgentManager {
  async createChildAgent(opts: { parentId: string, ... }): Promise<AgentInfo> {
    const parent = this.agents.get(opts.parentId)
    const parentTraceId = parent?.langfuseTraceId

    // 子智能体通过 parentTraceId 关联父 trace
    const extensions = [
      createChildAgentExtension(workDir),
      createLangfuseExtension(agentId, parentTraceId),
    ]
    // ...
  }
}
```

### 8.4 环境变量

```bash
LANGFUSE_SECRET_KEY=sk-lf-...
LANGFUSE_PUBLIC_KEY=pk-lf-...
LANGFUSE_BASEURL=https://cloud.langfuse.com
```

## 9. Plan Mode（规划模式）

参考 pi-mono 的 `plan-mode` 扩展，通过 extension 实现两阶段工作流。

### 8.1 两阶段切换

```typescript
// 作为 pi-mono extension 实现
const planModeExtension: ExtensionFactory = (pi) => {
  let phase: "planning" | "executing" = "planning"

  // 规划阶段：只允许只读工具 + 技能搜索
  const planningTools = ["read", "grep", "find", "ls", "search_skills", "get_skill_content"]

  // 执行阶段：全部工具可用
  const executionTools = [...planningTools, "write", "edit", "bash", "spawn_agent", "load_skill", "start_background", "check_background"]

  pi.on("before_agent_start", (event, ctx) => {
    if (phase === "planning") {
      pi.setActiveTools(planningTools)
      return {
        // 注入规划指令：要求产出 plan.yaml
        prependMessages: [{
          role: "user",
          content: "你当前处于规划阶段。请分析任务、搜索技能、制定计划写入 plan.yaml。完成后调用 confirm_plan 进入执行阶段。"
        }]
      }
    }
  })

  // confirm_plan 工具：切换到执行阶段
  pi.registerTool({
    name: "confirm_plan",
    label: "确认计划",
    description: "规划完成后调用此工具，切换到执行阶段。",
    parameters: Type.Object({}),
    async execute() {
      phase = "executing"
      pi.setActiveTools(executionTools)
      return { content: [{ type: "text", text: "已切换到执行阶段。" }], details: {} }
    },
  })
}
```

### 8.2 plan.yaml 格式

复用现有 houston 的 PLAN.yaml 格式：

```yaml
steps:
  - id: "1"
    title: "态势获取与分析"
    skill: "_通用作战筹划/态势分析"
    status: pending          # pending | running | completed | failed
  - id: "2"
    title: "方案拟制"
    skill: "_通用作战筹划/方案拟制"
    depends_on: ["1"]
    status: pending
```

### 8.3 Task Manager 视图

Agent Manager 监听 plan.yaml 的变化，维护一个实时的任务状态表。TUI 中展示为进度面板：

```typescript
interface PlanStep {
  id: string
  title: string
  skill: string
  status: "pending" | "running" | "completed" | "failed"
  agentId?: string           // 如果已 spawn 子智能体
  dependsOn: string[]
}

class PlanTracker {
  private steps: PlanStep[]

  // 从 plan.yaml 加载
  async loadFromFile(planPath: string): Promise<void>

  // 更新步骤状态
  updateStep(id: string, status: PlanStep["status"], agentId?: string): void

  // 获取可执行的步骤（依赖已完成）
  getReadySteps(): PlanStep[]

  // 获取全部步骤（用于 TUI 渲染）
  getAllSteps(): PlanStep[]
}
```

## 9. Background Task（后台任务）

后台任务是指智能体启动的**长时运行子进程**（如 server、编译、数据处理等），不是子智能体。子智能体是前台工作。

### 9.1 后台进程管理

```typescript
interface BackgroundTask {
  id: string
  command: string
  pid: number
  status: "running" | "completed" | "failed"
  logFile: string              // stdout/stderr 输出文件
  startedAt: Date
  exitCode?: number
}

class BackgroundTaskManager {
  private tasks: Map<string, BackgroundTask>

  // 启动后台进程，stdout/stderr 重定向到文件
  async start(command: string, cwd: string): Promise<BackgroundTask> {
    const id = generateId()
    const logFile = join(cwd, `.bg_${id}.log`)
    const proc = spawn("sh", ["-c", command], {
      cwd,
      stdio: ["ignore", createWriteStream(logFile), createWriteStream(logFile, { flags: "a" })],
      detached: true,
    })
    // ...
  }

  // 查看任务状态 + 日志尾部
  getStatus(id: string): { status: string, lastLog: string }

  // 终止后台进程
  kill(id: string): void
}
```

### 9.2 自定义工具

```typescript
const startBackgroundTool: ToolDefinition = {
  name: "start_background",
  label: "启动后台任务",
  description: "启动一个长时运行的后台进程（如 server）。stdout/stderr 输出到日志文件，可用 check_background 查看。",
  parameters: Type.Object({
    command: Type.String({ description: "要执行的命令" }),
  }),
  async execute(toolCallId, params) {
    // BackgroundTaskManager.start(params.command, cwd)
  },
}

const checkBackgroundTool: ToolDefinition = {
  name: "check_background",
  label: "查看后台任务",
  description: "查看后台任务的状态和最近日志输出。",
  parameters: Type.Object({
    task_id: Type.String({ description: "后台任务 ID" }),
  }),
  async execute(toolCallId, params) {
    // BackgroundTaskManager.getStatus(params.task_id)
  },
}
```

## 10. 长期记忆

仿照 Claude Code 的 memory 设计，基于 user ID 的文件存储 + `<system-reminder>` 注入。

### 10.1 文件结构

```
.memory/
├── {userId}/
│   ├── MEMORY.md              # 记忆索引（类似 Claude Code 的 MEMORY.md）
│   ├── user_profile.md        # 用户信息
│   ├── lesson_xxx.md          # 经验教训
│   └── preference_yyy.md      # 用户偏好
```

每个记忆文件格式：

```markdown
---
name: 经验名称
description: 一行描述
type: fact | preference | experience | lesson
---

记忆内容
```

`MEMORY.md` 是索引，只包含指向记忆文件的链接和简要描述。

### 10.2 注入方式

每次会话的第一个 user input 中，通过 `<system-reminder>` 标签注入记忆索引：

```typescript
pi.on("input", (event, ctx) => {
  if (isFirstUserMessage(ctx)) {
    const memoryIndex = readFileSafe(join(memoryDir, userId, "MEMORY.md"))
    if (memoryIndex) {
      return {
        transformedInput: `${event.text}\n\n<system-reminder>\n${memoryIndex}\n</system-reminder>`,
      }
    }
  }
})
```

### 10.3 读写方式

不需要专门的 save_memory/recall_memory 工具。系统提示词中告知智能体记忆文件的位置和格式（见 3.6 根智能体提示词），智能体通过内置 Read/Write 工具直接操作记忆文件。

## 12. 实现优先级

### Phase 1：最小可运行原型

1. **项目骨架**：package.json、tsconfig、pnpm 配置
2. **Skill Client**：REST API 封装（search、getContent）
3. **Skill Tree**：移植 build_skill_tree 逻辑
4. **MCP Client**：基于 `@modelcontextprotocol/sdk` 的 McpClientPool
5. **Langfuse Extension**：LLM 请求 + 工具调用 + 智能体嵌套 trace
6. **Agent Manager**：创建根智能体 + 子智能体，注入自定义工具
7. **Plan Mode**：规划/执行两阶段切换 + plan.yaml 产出
8. **简单 TUI**：复用 pi-mono 的交互模式，先跑通单智能体
9. **端到端验证**：spawn_agent → Read progress.md → result.md 流程

### Phase 2：完整验证

10. **Background Task**：后台任务管理 + 日志输出到文件
11. **load_skill 工具**：MCP 工具动态注入
12. **Task Manager 视图**：plan.yaml 步骤实时状态展示
13. **多智能体 TUI**：智能体树 + 进度面板
14. **跑通 _通用作战筹划**：三阶段五步骤端到端

### Phase 3：增强

15. **长期记忆**：文件存储 + `<system-reminder>` 注入
16. 上下文压缩策略调优
17. 错误恢复增强
