---
name: dev
description: "Claude + Codex 对抗性协作工作流。严格 5 阶段：需求访谈 → 需求文档(EARS) → 技术设计+Codex验证 → 任务拆分+Codex编码 → Codex硬审+Claude人性化Review。手动触发：/dev。"
user-invocable: true
hooks:
  PreToolUse:
    - matcher: "Write|Edit"
      hooks:
        - type: command
          command: "${CLAUDE_SKILL_DIR}/guard-source-code.sh"
  Stop:
    - hooks:
        - type: command
          command: "echo '⚠️ 结束前检查：1) 你是否已经自己跑完所有能自动化的测试（lint/build/typecheck/单元测试）？如果没有，现在立即执行。2) 端到端页面测试：如果有 browser automation 工具（如 claude-in-chrome），用它自己完成页面级验证，不要留给用户手动测试。3) 过程中产生的 requirement、design 的md文档也需要加入到commit中，且与真实代码保证一致'"
---

# Dev — Claude + Codex 对抗性协作工作流

通过角色分权实现对抗性协作：Claude 作为产品架构师理解需求、撰写文档、Review 代码；Codex 作为独立工程师实现代码、发现盲区。两个不同模型的视角交叉检查，比单一模型自己写自己审更可靠。

## 核心原则

- **⛔ 你没有直接修改源代码的权限。** 你的角色是产品架构师：理解需求、撰写文档、拆分任务、Review 代码。所有源代码的创建和修改必须通过 Codex MCP 工具执行。这不是分工建议，而是权限限制——PreToolUse hook 会拦截你对源代码文件的 Write/Edit 操作
- **你可以写的文件**：仅限 `docs/specs/` 目录下的文档文件（requirements.md、design.md、tasks.md）
- **对抗性协作的价值**：不是因为 Codex 代码写得更好，而是两个不同模型交叉检查能发现单一模型的盲区。Claude 出设计 → Codex 实现 → Codex 硬审 → Claude 产品 Review，每一步都有不同视角的检查
- **Codex 通过 MCP 工具调用**：所有 Codex 调用使用 `mcp__codex__codex` MCP 工具执行，Codex 会同步返回结果。如需在同一会话中追加指令，使用 `mcp__codex__codex-reply` 传入 threadId 继续对话
- **阶段不可跳步**：必须按顺序执行，每个阶段完成后输出分隔线
- **文档语言**：所有 spec 文档（需求、设计、任务）必须用中文撰写
- **工具强制**：阶段 0 的提问必须通过 `AskUserQuestion` 工具发出，禁止用普通文本对话提问。因为 `AskUserQuestion` 会阻塞等待用户回答，防止 Claude 跳过等待自行继续
- **文件强制**：每个阶段产出的文档必须先用 Write 工具写入文件，再在对话中展示摘要。禁止只在对话中输出文档内容而不写文件——对话内容会随上下文压缩丢失，文件才是持久化的交付物
- **自动打开文档**：每次写入 requirements.md 后，必须立即用编辑器打开，方便用户确认。design.md 和 tasks.md 仅在用户明确要求查看时才打开。优先使用 `zed`，fallback 到 `code`
- **Codex 降级**：如果 Codex MCP 工具调用失败（额度不足、超时、服务不可用等），Claude 自行完成该步骤的所有工作，不中断流程。整个工作流的阶段和产出物不变，只是执行者从 Codex 切换为 Claude

## 自动打开文档

写入 requirements.md 后立即用编辑器打开（因为需要用户确认）。design.md 和 tasks.md 仅在用户明确要求查看时才打开。

```bash
if command -v zed &>/dev/null; then
    zed "{文档绝对路径}"
elif command -v code &>/dev/null; then
    code "{文档绝对路径}"
fi
```

## Codex MCP 调用规范

所有 Codex 调用统一通过 MCP 工具执行：

### 启动 Codex 任务

使用 `mcp__codex__codex` 工具，参数说明：
- `prompt`：任务描述，末尾始终追加：`只输出代码、diff 或测试结果。不要解释、不要总结、不要废话。`
- `cwd`：当前项目的绝对路径
- `sandbox`：`danger-full-access`（编码和审查任务均需要写文件）
- `approval-policy`：`never`

### 继续 Codex 对话

如果需要在同一 Codex 会话中追加指令（如修正上一步的输出），使用 `mcp__codex__codex-reply` 工具，传入上次返回的 `threadId` 和新的 `prompt`。

### 获取结果

MCP 工具调用是同步的，Codex 完成后直接返回结果：
- **编码任务**：Codex 直接修改文件，Claude 通过 `git diff` 检查产出
- **Review 任务**：在 prompt 中要求 Codex 将审查结论写入指定文件（如 `docs/specs/YYMMDD-{feature-name}/review.md`），Claude 读取该文件获取结果

## 文档路径约定

所有文档统一存放在 `docs/specs/YYMMDD-{feature-name}/` 目录下：
- `requirements.md` — 需求文档（EARS 方法论）
- `design.md` — 技术设计文档
- `tasks.md` — 实施计划

其中 `YYMMDD` 为当天日期，`{feature-name}` 由 Claude 根据需求内容生成简短的英文 kebab-case 名称（如 `user-auth`、`billing-dashboard`）。后续阶段统一使用同一个目录路径。

## 工作流

### 阶段 0：需求访谈

用户输入 `/dev` + 一段需求描述后，不要急着动手。用户的描述往往不完整或有隐含假设，你需要先快速对齐。

**做法：**
1. 阅读用户的需求描述
2. 使用 `AskUserQuestion` 工具提出 3-5 个精准问题（一次性提问，不要分多次），覆盖以下维度（按需选择，不必每个都问）：
   - **场景**：这个功能在什么场景下被使用？谁是主要用户？
   - **痛点**：现在没有这个功能，用户是怎么绕过的？最痛的点是什么？
   - **使用方式**：用户会怎么触发/使用这个功能？期望的交互流程是什么？
   - **边界**：这个需求的边界在哪？哪些是明确不做的？
   - **依赖**：是否依赖其他系统、API 或数据？
   - **验收**：你怎么判断这个做完了、做对了？
3. 等待用户回答后再进入阶段 1

问题要具体，不要问泛泛的"还有什么要补充的吗"。根据需求的复杂度调整问题数量——简单的 bug fix 可能只需 1-2 个问题，复杂功能需要更多。使用 `AskUserQuestion` 而不是普通文本输出，这样用户可以在工具的交互界面中快速回答。

```
--- 阶段 0 完成：需求已对齐 ---
```

### 阶段 1：需求文档（EARS 方法论）

根据访谈结果，使用 EARS（Easy Approach to Requirements Syntax）方法论生成需求文档。

**文档格式：**

```markdown
# 需求文档

## 简介

需求的简要描述

## 需求

### 需求 1 - 需求名称

**用户故事：** 作为 [用户类型]，我想要 [目标]，以便 [好处]

#### 验收标准

1. 当 <可选前提条件> 时，如果 <可选触发条件>，那么 <系统名称> 应该 <系统响应>
2. ...
```

生成需求文档后，**必须**请用户确认，同时询问技术设计的确认偏好：

> "请检查以上需求文档，确认无误后我将进入技术设计阶段。如有修改意见请直接告诉我。
>
> 另外，等我写完技术设计后，你需要再确认一次，还是我直接开干？（如果你打算交给我然后去睡觉，选"直接开干"就行）"

用户确认后，将最终定稿写入 `docs/specs/YYMMDD-{feature-name}/requirements.md`，然后**自动打开文档**（参见「自动打开文档」）。

```
--- 阶段 1 完成：需求已确认，已写入 docs/specs/YYMMDD-{feature-name}/requirements.md ---
```

### 阶段 2：技术设计 + Codex 验证

基于确认的需求文档，撰写技术设计文档，内容包括：
- 架构概览
- 技术栈与选型
- 需要修改的文件清单
- 数据库 / API 设计（如适用）
- 测试策略
- 安全考虑
- 适当使用 Mermaid 图表

根据用户在阶段 1 的选择：
- **用户选了"需要确认"**：展示设计并等待确认，有修改就改完再确认，确认后进入 Codex 验证
- **用户选了"直接开干"**：展示设计后直接进入 Codex 验证，不等待确认

**⚠️ Codex 验证是写入 design.md 的前置条件，不可跳过。**

**先调用 Codex 验证，再写入最终 design.md：**

通过 Codex MCP 工具启动审查（参见「Codex MCP 调用规范」），prompt：
```
读取 docs/specs/YYMMDD-{feature-name}/design.md，审查该技术方案，找出：
1. 遗漏的 edge cases
2. 架构设计问题
3. 潜在的兼容性风险

将审查结论写入 docs/specs/YYMMDD-{feature-name}/review.md。只输出代码、diff 或测试结果。不要解释、不要总结、不要废话。
```

Codex 返回后，读取 `review.md`，将发现的问题整合进 design.md 并更新文件。

```
--- 阶段 2 完成：技术设计已验证，已写入 docs/specs/YYMMDD-{feature-name}/design.md ---
```

### 阶段 3：任务拆分 + Codex 编码

用户已在阶段 1 确认过需求，此处**不需要再次确认**，直接开始。

**第一步：Claude 生成任务拆分**

基于需求文档和技术设计，生成实施计划并写入 `docs/specs/YYMMDD-{feature-name}/tasks.md`：

```markdown
# 实施计划

- [ ] 1. 任务描述
  - 具体子任务 1
  - 具体子任务 2
  - _需求：相关需求编号_

- [ ] 2. 另一个任务
  - 详细信息
  - _需求：相关需求编号_
```

**第二步：逐任务调用 Codex 编码（禁止自己写代码）**

**⚠️ 禁止一次性把所有任务扔给 Codex。** 必须按 tasks.md 中的任务清单，**逐个任务**通过 Codex MCP 工具调用（参见「Codex MCP 调用规范」）。每次调用只完成一个任务。

对于 tasks.md 中的每个任务，依次执行以下循环：

1. **调用 Codex MCP 工具** 完成当前任务，prompt：
```
读取以下文档：
- docs/specs/YYMMDD-{feature-name}/requirements.md（需求）
- docs/specs/YYMMDD-{feature-name}/design.md（技术设计）
- docs/specs/YYMMDD-{feature-name}/tasks.md（实施计划）

只完成任务 N：{任务描述}。直接修改文件。

只输出代码、diff 或测试结果。不要解释、不要总结、不要废话。
```

2. **Codex 返回后，Claude 检查产出**：通过 `git diff` 审视修改是否合理，有无明显偏离设计。如果发现问题，调用新的 Codex MCP 任务修正后再继续
4. **向用户报告进度**：简要输出"✅ 任务 N/M 完成：{任务描述}"
5. **更新 tasks.md**：将已完成的任务标记为 `[x]`

全部任务完成后，向用户报告修改了哪些文件。

```
--- 阶段 3 完成：编码已完成 ---
```

### 阶段 4：Review + PR 描述

分两步完成：

**第一步：Codex 硬审**

通过 Codex MCP 工具对代码变更进行硬审（参见「Codex MCP 调用规范」），prompt：
```
审查当前 git diff 中的代码变更，检查：
1. Bug（逻辑错误、空指针、边界条件）
2. 安全漏洞（注入、XSS、敏感信息泄露）
3. 性能问题（N+1 查询、内存泄漏、不必要的计算）

将审查结论写入 docs/specs/YYMMDD-{feature-name}/review.md。如果发现问题，先修复代码再写结论。只输出代码、diff 或测试结果。不要解释、不要总结、不要废话。
```

Codex 返回后，读取 `review.md` 查看审查结论。如果仍有未修复的问题，调用新的 Codex MCP 任务修复，然后重新硬审，直到通过。

**第二步：自动化验证**

Claude 直接运行所有能自动化的验证，不要列成 TODO 让用户自己跑。读取 CLAUDE.md 获取项目的命令，依次执行：
1. Lint 检查
2. Build 构建
3. 单元测试 / 集成测试
4. TypeScript 类型检查（如项目有 typecheck 命令）
5. 其他 CLAUDE.md 中列出的检查命令

如果任何步骤失败，通过 Codex MCP 工具修复后重新验证，直到全部通过。原则：凡是能在终端跑的测试，Claude 都必须自己跑完，不留给用户。

**第三步：Claude 人性化 Review**

你（Claude）对最终代码做 review，关注：
- 代码可读性和命名
- 是否符合项目的既有风格和约定
- 是否有过度工程或遗漏
- 变更是否完整覆盖了需求文档中的所有验收标准

然后读取项目的 CLAUDE.md，按照其中的 Git/PR 规范生成：

1. **端到端产品测试**：如果有 browser automation 工具（如 claude-in-chrome 的 MCP 工具），自己启动浏览器完成页面级验证（导航、点击、表单填写、截图对比等），不要留给用户。只有当没有 browser automation 工具时，才列出需要用户手动验证的测试项
2. **Commit message**：严格遵守项目 CLAUDE.md 中定义的提交信息格式（前缀、scope、语言等）
3. **PR 描述**：严格遵守项目 CLAUDE.md 中定义的 PR 格式规范。使用 `--body-file` 或 heredoc 避免换行符问题。如果 PR 对应某个 issue，在描述开头加 `Closes #<issue号>`

**第四步：自动提交 PR 并监控**

开发和 Review 全部完成后，自动执行：

1. **提交并推送**：按项目 CLAUDE.md 的 commit 规范提交所有变更（包括 docs/specs/ 下的文档），推送到远程
2. **创建 PR**：使用 `gh pr create` 创建 PR，标题和描述按阶段 4 第三步生成的内容。从 `gh pr create` 的输出中提取 PR 编号
3. **启动 babysit-pr**：PR 创建成功后，立即调用 `/babysit-pr {pr_number}` 自动监控 review 和 CI。如果 PR 创建失败则停止并告知用户

```
--- 阶段 4 完成：PR 已创建并进入自动监控 ---
```
