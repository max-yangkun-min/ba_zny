# 技术设计

## 架构概览

```mermaid
sequenceDiagram
    participant R as Root Agent
    participant PM as Plan Mode
    participant SD as Skill Downloader
    participant SR as Skill Registry
    participant FS as sessionDir/.blade/skills/
    participant CA as Child Agent
    participant RL as ResourceLoader

    R->>PM: write_plan (含 skill_id)
    R->>PM: confirm_plan
    PM->>SD: 提取 PLAN.yaml 中的 skill_id 列表
    SD->>SR: GET /skills/{id}/download (ZIP)
    SR-->>SD: ZIP 压缩包
    SD->>FS: 解压到 .blade/skills/{sanitized_id}/
    SD->>SD: 解析 [[references]]，递归下载子 skill
    PM-->>R: 进入执行阶段

    R->>CA: spawn_agent(skillId, task)
    CA->>RL: DefaultResourceLoader(additionalSkillPaths)
    RL->>FS: 扫描 .blade/skills/
    RL-->>CA: system prompt 含 skill title+description
    Note over CA: 第一条 user message = task + <system-reminder>
```

## 核心设计决策

### 1. `additionalSkillPaths` vs `skillsOverride`

选择 `additionalSkillPaths`。理由：
- pi-mono v0.59.0 的 `DefaultResourceLoaderOptions` 已支持 `additionalSkillPaths: string[]`（`resource-loader.d.ts:56`）
- 配合 `noSkills: true` 使用时，禁用默认发现路径（不向上回溯），仅加载 `additionalSkillPaths` 指定的目录
- pi-mono 自动处理 SKILL.md 的 frontmatter 解析和 `Skill` 对象构造，无需我们自行实现扫描逻辑
- 比 `skillsOverride` 代码更少、更不易出错

### 2. Skill ID 到目录名的映射

Skill ID 含斜线（如 `blade/battle-analysis`），不能直接作为文件系统目录名。

**映射规则**：`/` → `____`（四个下划线）

```
blade/battle-analysis  →  blade____battle-analysis
```

Skill ID 固定为 `org/skill_name` 两层结构，不存在更深的嵌套。

选四个下划线而非其他分隔符的原因：
- 与 skill name 中可能出现的单下划线区分，四个连续下划线不会与正常命名冲突
- 可逆映射：`____` → `/` 可以恢复原始 skill ID

### 3. 下载方式：ZIP 压缩包

Skill Registry 提供专用下载端点 `GET /skills/{id}/download`，返回 ZIP 压缩包（Python 端 `skill_registry.py:342-410` 已有对应实现）。

**下载流程**：
1. 请求 `{SKILL_REGISTRY_URL}/skills/{encoded_id}/download`
2. 接收 ZIP 响应体
3. 解压到临时目录 `.tmp_{sanitized_id}`
4. 在解压内容中递归查找 `SKILL.md`
5. 将包含 `SKILL.md` 的目录移动到 `sessionDir/.blade/skills/{sanitized_id}/`
6. 清理临时目录

**与 Python 端的差异**：
- Python 端用 `__`（双下划线）拍平 skill ID，pi-prototype 用 `____`（四个下划线）
- 两端各自独立，session dir 不共享，无需统一

**ZIP 解压安全**：需验证路径遍历（path traversal），确保解压的文件不会逃逸出目标目录

### 4. SKILL.md 格式

ZIP 包解压后直接使用其中的 SKILL.md，无需额外构造。Registry 打包时已确保包含符合 pi-mono 规范的 frontmatter（`name`、`description`）。

**风险**：pi-mono 通过 `additionalSkillPaths` 加载时，可能要求 `name` 与目录名匹配。我们的目录名含 `____` 而 name 不含。
**缓解**：测试验证；如不匹配则降级到 `skillsOverride` 手动构造 Skill 对象

### 4. 子智能体 Skill 注入

**当前**（`makeChildAgentPrompt`）：完整 skill 内容注入 system prompt → 占大量 token

**改造后**：
- system prompt 不再包含 skill 内容，只保留工作目录规则和文件规范
- 子智能体的第一条 user message 结构：

```
{task}

<system-reminder>以上任务要求使用技能：{skillName}（ID: {skillId}）。
你可以通过 get_skill_content 获取完整技能文档，或通过 load_skill 加载其 MCP 工具。</system-reminder>
```

- 通过 `additionalSkillPaths` 加载的本地 skill，pi-mono 会在 system prompt 中注入 title+description 概览
- 子智能体看到概览后，结合 `<system-reminder>` 的指引，自行决定是否需要 `get_skill_content`

## 需要修改的文件清单

| 文件 | 改动类型 | 说明 |
|------|---------|------|
| `src/skill-downloader.ts` | **新建** | Skill 下载器：ZIP 下载、解压、递归下载 references |
| `src/skill-client.ts` | 修改 | 新增 `download(skillId)` 方法，请求 `/skills/{id}/download` 端点 |
| `src/custom-tools.ts` | 修改 | 新增 `download_skill` 工具定义 |
| `src/plan-mode.ts` | 修改 | PlanStep 增加 `skill_id`；confirm_plan 后自动下载 |
| `src/agent-manager.ts` | 修改 | ResourceLoader 添加 `additionalSkillPaths` |
| `src/prompts.ts` | 修改 | `makeChildAgentPrompt` 去掉 skill 内容注入 |
| `src/types.ts` | 修改 | `CustomToolDeps` 增加 `downloadSkill` 方法签名 |

## 详细设计

### 修改：`src/skill-client.ts`

新增 `download()` 方法，请求 ZIP 下载端点：

```typescript
/** 从 Registry 下载 skill 的 ZIP 压缩包，返回 ArrayBuffer */
async download(skillId: string): Promise<ArrayBuffer> {
  const encodedId = encodeSkillId(skillId)
  const url = new URL(`/skills/${encodedId}/download`, this.baseUrl)
  const response = await this.#fetchImpl(url, {
    headers: { Accept: "application/zip" },
  })
  if (!response.ok) {
    throw new SkillClientResponseError(
      `Skill download failed: ${response.status} ${response.statusText}`,
      response.status,
      response.statusText,
    )
  }
  return response.arrayBuffer()
}
```

### 新文件：`src/skill-downloader.ts`

```typescript
import { access, constants as fsConstants, mkdir, readFile, readdir, rename, rm } from "node:fs/promises"
import { join, resolve, relative } from "node:path"
import { SkillClient } from "./skill-client.js"
import { extractRefs } from "./skill-tree.js"

const MAX_DOWNLOAD_DEPTH = 6

/** Skill ID 中的 "/" 替换为 "____" */
export function sanitizeSkillId(skillId: string): string {
  return skillId.replaceAll("/", "____")
}

/** "____" 还原为 "/" */
export function unsanitizeSkillId(dirName: string): string {
  return dirName.replaceAll("____", "/")
}

export function skillsDir(sessionDir: string): string {
  return join(sessionDir, ".blade", "skills")
}

export interface DownloadResult {
  downloaded: string[]   // 成功下载的 skill ID
  skipped: string[]      // 已存在跳过的 skill ID
  failed: string[]       // 下载失败的 skill ID
}

export async function downloadSkill(
  skillClient: SkillClient,
  sessionDir: string,
  skillId: string,
): Promise<DownloadResult> {
  const result: DownloadResult = { downloaded: [], skipped: [], failed: [] }
  const visited = new Set<string>()
  await downloadRecursive(skillClient, sessionDir, skillId, visited, result, 0)
  return result
}

async function downloadRecursive(
  skillClient: SkillClient,
  sessionDir: string,
  skillId: string,
  visited: Set<string>,
  result: DownloadResult,
  depth: number,
): Promise<void> {
  if (depth > MAX_DOWNLOAD_DEPTH || visited.has(skillId)) return
  visited.add(skillId)

  const baseDir = skillsDir(sessionDir)
  const sanitized = sanitizeSkillId(skillId)
  const canonicalDir = join(baseDir, sanitized)
  const skillMdPath = join(canonicalDir, "SKILL.md")

  // 已存在则跳过
  try {
    await access(skillMdPath, fsConstants.F_OK)
    result.skipped.push(skillId)
    return
  } catch { /* 不存在，继续下载 */ }

  try {
    // 1. 下载 ZIP
    const zipBuffer = await skillClient.download(skillId)

    // 2. 解压到临时目录（使用 Node.js 内置或轻量 ZIP 库）
    const tmpDir = join(baseDir, `.tmp_${sanitized}`)
    await mkdir(tmpDir, { recursive: true })
    await extractZip(Buffer.from(zipBuffer), tmpDir)

    // 3. 查找 SKILL.md
    const mdPath = await findFileRecursive(tmpDir, "SKILL.md")
    if (!mdPath) {
      await rm(tmpDir, { recursive: true, force: true })
      result.failed.push(skillId)
      return
    }

    // 4. 移动 skill 目录到规范位置
    const skillRoot = join(mdPath, "..")  // SKILL.md 所在目录
    await rm(canonicalDir, { recursive: true, force: true })
    await rename(skillRoot, canonicalDir)
    await rm(tmpDir, { recursive: true, force: true })

    result.downloaded.push(skillId)

    // 5. 递归下载 references
    const content = await readFile(join(canonicalDir, "SKILL.md"), "utf8")
    const refs = extractRefs(content)
    const namespace = extractNamespace(skillId)
    for (const ref of refs) {
      const refId = namespace ? `${namespace}${ref}` : ref
      await downloadRecursive(skillClient, sessionDir, refId, visited, result, depth + 1)
    }
  } catch {
    result.failed.push(skillId)
  }
}

function extractNamespace(skillId: string): string {
  const lastSlash = skillId.lastIndexOf("/")
  return lastSlash >= 0 ? skillId.slice(0, lastSlash + 1) : ""
}
```

**ZIP 解压实现**：Node.js 没有内置 ZIP 支持。两个选项：
- **方案 A**：使用已有依赖 `@mariozechner/pi-coding-agent` 中的 exec 工具调用系统 `unzip` 命令
- **方案 B**：添加轻量依赖如 `yauzl`（纯 JS，无 native 依赖）

推荐 **方案 A**（调用 `unzip` 命令），因为：macOS/Linux 均自带 `unzip`，无需新增依赖，且 Python 端也是类似的解压逻辑

### 修改：`src/plan-mode.ts`

**PlanStep 接口**：

```typescript
export interface PlanStep {
  id: string
  title: string
  skill: string
  skillId?: string  // 新增
  description?: string
  status: PlanStepStatus
  agentId?: string
  dependsOn: string[]
  steps: PlanStep[]
}
```

**YAML 解析**：在 `validateSteps` 中读取 `skill_id` 字段。

**write_plan 描述**：更新 YAML 格式示例，增加 `skill_id` 字段说明。

**confirm_plan**：确认后调用 `downloadSkill` 批量下载：

```typescript
// 在 setExecutingPhase() 调用后
const allSteps = flattenSteps(tracker.getData().steps)
const skillIds = [...new Set(
  allSteps.map(s => s.skillId).filter(Boolean) as string[]
)]
// 并行下载，失败不阻塞
await Promise.allSettled(
  skillIds.map(id => downloadSkill(skillClient, sessionDir, id))
)
```

### 修改：`src/agent-manager.ts`

**ResourceLoader 配置**：

```typescript
const resourceLoader = new DefaultResourceLoader({
  cwd: input.workDir,
  systemPrompt: input.systemPrompt,
  extensionFactories: sessionExtensions,
  noSkills: true,
  noExtensions: true,
  additionalSkillPaths: [skillsDir(this.sessionDir)],  // 新增
})
```

**createChildAgent**：不再获取完整 skill content 构造 system prompt，改为传递 skill 元信息。

```typescript
async createChildAgent(options: CreateChildAgentOptions): Promise<AgentInfo> {
  const parent = this.#agents.get(options.parentId)
  if (!parent) throw new Error(`未找到父智能体: ${options.parentId}`)

  this.#childAgentCounter += 1
  // 只获取 metadata，不获取完整 content
  const skill = await this.skillClient.getContent(options.skillId)
  const agentId = generateAgentId(this.#childAgentCounter, skill.name || skill.id)
  const workDir = this.#resolveChildWorkDir(options.outputDir ?? agentId)

  await this.#prepareChildWorkspace(workDir)

  const agent = await this.#createAgentRecord({
    id: agentId,
    parentId: parent.id,
    skillId: skill.id,
    task: options.task,
    workDir,
    systemPrompt: makeChildAgentPrompt(workDir),  // 不再传 task 和 skill content
    abortSignal: options.abortSignal,
    isChild: true,
    extensions: [],
  })

  // 第一条 user message 包含 task + system-reminder
  const userMessage = formatChildUserMessage(options.task, skill.name, skill.id)
  agent.runPromise = this.#runAgent(agent, userMessage, {
    abortSignal: options.abortSignal,
    ensureResultFile: true,
  })

  if (options.blocking !== false) {
    await agent.runPromise
  }

  return snapshotAgent(agent)
}
```

### 修改：`src/prompts.ts`

```typescript
// makeChildAgentPrompt 简化：只保留工作目录规则，不注入 skill 内容
export function makeChildAgentPrompt(workDir: string): string {
  return `你是一个专注执行单一任务的子智能体。
...（保留 Working Directory、Planning with Files、执行规则等部分）...`
}

// 新增：构造子智能体的第一条 user message
export function formatChildUserMessage(
  task: string,
  skillName: string,
  skillId: string,
): string {
  return `${task}

<system-reminder>以上任务要求使用技能：${skillName}（ID: ${skillId}）。
你可以通过 get_skill_content 获取完整技能文档，或通过 load_skill 加载其 MCP 工具。</system-reminder>`
}
```

### 修改：`src/custom-tools.ts`

新增 `download_skill` 工具：

```typescript
{
  name: "download_skill",
  label: "下载技能",
  description: "将技能从 Skill Registry 下载到本地 session 目录，包括递归下载引用的子技能。",
  parameters: skillIdParameters,
  async execute(_toolCallId, rawParams) {
    const params = rawParams as Record<string, unknown>
    const skillId = readRequiredString(params, "skill_id")
    const result = await deps.downloadSkill(skillId)
    return jsonResult(result)
  },
}
```

### 修改：`src/types.ts`

`CustomToolDeps` 增加：

```typescript
downloadSkill(skillId: string): Promise<DownloadResult>
```

## 测试策略

1. **单元测试**：`skill-downloader.ts` 的 `sanitizeSkillId`/`unsanitizeSkillId` 映射
2. **集成测试**：mock SkillClient，验证 `downloadSkill` 递归下载和去重逻辑
3. **端到端验证**：
   - 启动 Skill Registry → 执行 plan → confirm → 检查 `.blade/skills/` 目录结构
   - spawn_agent 后检查子智能体 system prompt 是否包含 skill 概览
   - 子智能体是否能通过 `get_skill_content` 获取详情

## 风险与缓解

| 风险 | 影响 | 缓解措施 |
|------|------|---------|
| pi-mono `additionalSkillPaths` 要求 name 与目录名匹配 | skill 无法被加载 | 测试验证；如不匹配则降级到 `skillsOverride` 手动构造 Skill 对象 |
| plan 中 skill_id 缺失 | confirm_plan 时无法自动下载 | 回退到用 skill 名称搜索匹配 |
| Skill Registry 不可用 | 下载失败 | 下载失败不阻塞流程，记录 warning，智能体仍可通过现有远程工具重试 |
| ZIP 包结构不一致 | 找不到 SKILL.md | 递归查找 SKILL.md，兼容多层嵌套 |
| 系统缺少 `unzip` 命令 | 解压失败 | macOS/Linux 均自带；如需跨平台则降级到 `yauzl` 库 |
