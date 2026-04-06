---
name: dev
description: "Claude + Codex 对抗性协作工作流。需求访谈 → 需求文档 → 技术设计 → 编码 → 反思 → 文档对齐。手动触发：/dev。"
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
          command: "echo '⚠️ 结束前检查：1) 是否跑完所有自动化测试（lint/build/typecheck/单元测试）？2) 有 browser automation 工具时，是否完成了页面级验证？3) docs/specs/ 文档是否与代码一致并已加入 commit？'"
---

# Dev — Claude + Codex 对抗性协作工作流

Claude 作为产品架构师（需求、文档、Review），Codex 作为独立工程师（编码、硬审）。两个不同模型交叉检查，比单一模型自己写自己审更可靠。

## 权限与工具规范

- **⛔ Claude 没有直接修改源代码的权限**（PreToolUse hook 强制），所有源代码修改通过 `mcp__codex__codex` 执行。Claude 只能写 `docs/specs/` 下的文件
- **Codex MCP 调用**：`mcp__codex__codex`（新任务）/ `mcp__codex__codex-reply`（同会话追加）。prompt 末尾始终追加：`只输出代码、diff 或测试结果。不要解释、不要总结、不要废话。` sandbox 用 `danger-full-access`，approval-policy 用 `never`
- **Codex 有 Pencil MCP 工具**：涉及 UI 实现时，在 Codex prompt 中指定 `.pen` 文件路径和相关节点 ID，让它自行使用 Pencil 工具（截图、读取节点、导出图片等）对照原型图实现，避免丢失视觉设计细节
- **Codex 降级**：Codex 不可用时 Claude 自行完成，流程和产出物不变
- **文件强制**：每阶段产出必须先 Write 写入文件再展示摘要。对话会被压缩，文件才持久
- **自动打开**：写入 requirements.md 后用 `zed`（fallback `code`）打开。design.md / tasks.md 仅用户要求时打开
- **文档路径**：`docs/specs/YYMMDD-{feature-name}/`（requirements.md、design.md、tasks.md）
- **提问工具**：需求访谈阶段必须用 `AskUserQuestion`（阻塞等待），禁止普通文本提问

## 工作流

### 阶段 0：需求访谈

先并行启动 2-3 个 explorer agent 调查代码库（相似功能、相关架构、集成点），建立上下文后再提问。

采用苏格拉底式提问，多轮对话逐步深入，直到对需求的置信度达到 95%。每轮可以问多个相关问题，但要有深度递进而非平铺罗列。

用 `AskUserQuestion` 提问。

```
--- 阶段 0 完成：需求已对齐 ---
```

### 阶段 1：需求文档

用 EARS 方法论生成需求文档（格式参考 CLAUDE.md）。

**关键决策必须编号（D-01, D-02...）**，写在需求文档的「关键决策」章节中。后续所有 Codex 调用都要引用此文档，防止决策在跨 agent 传递中丢失。

写入 requirements.md → 自动打开 → 请用户确认，同时询问：

> "技术设计写完后你需要再确认一次，还是我直接开干？"

```
--- 阶段 1 完成：需求已确认 ---
```

### 阶段 2：技术设计 + Codex 验证

1. Claude 撰写技术设计（架构、选型、文件清单、API/DB 设计、测试策略、安全考虑），写入 design.md
2. 调用 Codex 审查设计，找出遗漏的 edge cases、架构问题、兼容性风险，结论写入 review.md。整合反馈后更新 design.md
3. 根据用户在阶段 1 的选择决定是否等待用户确认

```
--- 阶段 2 完成：技术设计已验证 ---
```

### 阶段 3：任务拆分 + Codex 编码

**任务拆分**：按**垂直切片**拆分（每个任务包含完整功能切面，而非水平分层），写入 tasks.md。

**粒度原则——按变更规模自适应**：
- **小型功能**（≤10 个文件，如页面重设计、路由重构、新增一个完整特性）：**1 个任务**，一次性交给 Codex。把所有要改的文件、新建的文件、设计意图都写在一个 prompt 里
- **中型功能**（10-25 个文件，跨多个模块）：**2-3 个任务**，按逻辑层或功能域拆分（如"后端 API + store 层"和"前端页面 + 路由"）
- **大型功能**（>25 个文件，涉及架构变更）：**3-5 个任务**，按垂直切片拆分，每个任务是一个用户可感知的功能切片

判断标准是 design.md 中的"需要修改/新建的文件"清单。如果所有文件加起来不超过 10 个，不要拆——拆了反而增加 Codex 上下文断裂的风险

**格式**：

```markdown
- [ ] 1. 实现用户登录 API
  - **文件**: server/src/auth/login.py, server/src/auth/jwt.py
  - **做什么**: 用 jose 实现 JWT（不用 jsonwebtoken，有 CommonJS 兼容问题）。校验凭据后返回 httpOnly cookie
  - **完成标准**: `curl -X POST localhost:8927/api/auth/login -d '{"email":"test@test.com","password":"test"}' -i` 返回 200 + Set-Cookie；错误凭据返回 401
  - **测试**: 写单元测试覆盖成功登录、错误密码、空参数三种情况
  - **关联决策**: D-01, D-03

- [ ] 2. 添加会话列表侧边栏
  - **文件**: web/apps/web/src/components/session/SessionList.tsx, web/packages/core/src/stores/session.ts
  - **做什么**: 从 Zustand store 读取会话列表，点击切换会话，空状态显示引导文案
  - **完成标准**: 启动前端后，侧边栏显示会话列表；点击某会话后 URL 变为 /session/{id} 且聊天区切换内容；无会话时显示"开始新对话"
  - **测试**: 不强求（UI 胶水代码，由端到端测试覆盖）
  - **关联决策**: D-02
```

**逐任务调用 Codex 编码**（禁止一次性全扔）。每个任务的 Codex prompt 必须引用 requirements.md、design.md、tasks.md。

每个任务完成后：
1. `git diff` 检查产出，有问题则调 Codex 修正
2. 调用 Codex 执行该任务的完成标准验证，不通过则修正
3. 更新 tasks.md 标记完成
4. **原子 commit**（一个任务一个 commit，含 tasks.md 状态更新，方便 git bisect）
5. 简要报告进度

**编码阶段自主决策，不打断用户**：
- 小问题（bug、缺失导入、类型错误）直接修
- 大变更（架构调整、提示词修改）先按最保守方案继续，记录下来留给反思环节
- 发现重要但不阻塞本功能的问题：`gh issue create` 提 issue，内容详细到无上下文也能理解

```
--- 阶段 3 完成：编码已完成 ---
```

### 阶段 4：Review + 自动化验证

**Codex 硬审**：审查 git diff，检查 bug、安全漏洞、性能问题。发现问题先修复再写结论到 review.md。

**自动化验证**：读取 CLAUDE.md 获取命令，依次跑 lint / build / typecheck / 测试。失败则调 Codex 修复后重跑。凡是能在终端跑的，Claude 都自己跑完。

**Claude Review**：代码可读性、项目风格、过度工程、需求覆盖完整性。

**端到端测试**：有 browser automation 工具（如 claude-in-chrome）时自己完成页面级验证，没有时才列出手动测试项。

```
--- 阶段 4 完成：Review 通过 ---
```

### 阶段 5：反思（独立上下文）

启动一个全新的 Codex agent（独立上下文，不携带编码阶段的惯性），执行反思：

Codex prompt：
```
读取以下文件，对本次实现做全面反思：
- docs/specs/YYMMDD-{feature-name}/requirements.md（需求和关键决策）
- docs/specs/YYMMDD-{feature-name}/design.md（技术设计）
- git diff main（所有代码变更，含未提交的工作区修改）

检查以下维度：
1. 代码质量：有没有更简洁的写法、重复代码、过度抽象
2. 架构合理性：模块边界、扩展性、与既有代码的一致性
3. Scope reduction 检查：逐条核对需求文档中的决策（D-01, D-02...），是否每条都被完整实现，有没有被悄悄简化

对每个发现的问题：直接修复代码。不要只提建议。
将反思总结写入 docs/specs/YYMMDD-{feature-name}/reflection.md。
```

Claude 读取 reflection.md 和 git diff，审视 Codex 的修改是否合理。不合理的回退。

**如果阶段 5 产生了代码修改，必须重跑阶段 4 的自动化验证（lint / build / typecheck / 测试），防止反思引入回归。**

```
--- 阶段 5 完成：反思已完成 ---
```

### 阶段 6：文档对齐 + 经验沉淀 + 提交 PR

1. **文档对齐**：更新 `docs/specs/` 下的需求和设计文档，使其反映最终实现的真实状态
2. **经验沉淀**：通过 Codex 将本次开发中有复用价值的、非显而易见的经验教训写入 CLAUDE.md（Claude 受 hook 限制无法直接编辑 CLAUDE.md）
3. **提交 PR**：按 CLAUDE.md 的 commit/PR 规范提交所有变更（含 docs/specs/），创建 PR。如果对应 issue，描述开头加 `Closes #<issue号>`。用 `--body-file` 或 heredoc 避免换行符问题
4. **启动监控**：PR 创建成功后调用 `/babysit-pr {pr_number}`

```
--- 阶段 6 完成：PR 已创建并进入自动监控 ---
```
