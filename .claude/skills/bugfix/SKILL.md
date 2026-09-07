---
name: bugfix
description: "Bug 修复工作流：诊断 → Codex 修复 → 验证 → PR → babysit。简单 bug 直接修，复杂 bug 走假设驱动诊断。"
user-invocable: true
hooks:
  Stop:
    - hooks:
        - type: command
          command: "echo '⚠️ 结束前检查：1) 验证是否全部跑完（lint/typecheck/测试）？2) 是否已创建 PR 并启动 babysit？3) 临时调试代码是否已清理？'"
---

# Bugfix — Bug 修复工作流

通过 Claude 诊断 + Codex 修复的分工实现对抗性协作。Claude 负责定位问题、审查代码；Codex 负责写修复代码和回归测试。

## 三条规则

1. **复杂 bug 如果没有找到明确根因，不写修复**
2. **最小 diff，不搞顺手重构**
3. **验证自己跑完，不留给用户**

## Codex 调用规范

与 `/dev` 一致：

- 使用 `mcp__codex__codex` 工具，`sandbox: danger-full-access`，`approval-policy: never`
- prompt 末尾追加：`只输出代码、diff 或测试结果。不要解释、不要总结、不要废话。`
- `cwd` 设为当前项目绝对路径
- 需要继续对话时用 `mcp__codex__codex-reply` + `threadId`
- Codex 不可用时 Claude 自行完成，流程不变

## 工作流

### 入口：判断复杂度

收到 bug 描述（用户描述 / issue 链接 / 错误日志 / Langfuse 链接）后：

1. 读相关代码、错误信息、`git log`
2. 判断：**能否立刻定位问题？**
   - **能** → 简单 bug，走简单路径
   - **不能**（根因不明、需要加日志/做实验才能定位、跨模块、涉及并发/状态/时序）→ 复杂 bug，直接走复杂路径

---

### 简单路径

**第一步：Codex 直接修复**

调用 Codex，prompt 包含：
- 问题描述和定位结论
- 要求写回归测试 + 修复代码
- 指明项目测试框架（Python: pytest / Web: vitest 或项目实际使用的）

**第二步：验证**

Claude 跑项目的全部自动化检查：

```bash
# Python
uv run ruff check core/src/ host/src/ server/src/ tests/
uv run pytest

# Web（如果改了前端）
cd web && pnpm lint && pnpm typecheck
```

**判断：验证通过？**
- **通过** → 进入 PR 阶段
- **不通过** → 升级为复杂 bug，进入复杂路径（不再尝试简单修复）

---

### 复杂路径

#### 第一步：假设驱动诊断

1. **列假设**：根据症状列 3-5 个可能的根因，按可能性排序
2. **逐个验证**：每次只验一个假设
   - 验证手段：加临时日志、写临时测试、读代码追踪数据流、`git log` / `git blame`
   - Claude 可以自己加调试代码（这不是修复代码）
   - 每个假设标记为：**确认** / **排除** / **不确定**
3. **3 次假设全部排除 → 停下来问用户**，可能是架构问题而非 bug

```
使用 AskUserQuestion 工具：

"3 个假设都已排除，这可能不是简单的代码 bug。
我目前的发现：{已排除的假设和证据}

A) 我有新线索：{用户补充}
B) 这是架构问题，我们讨论一下怎么处理
C) 先放一放，我来看看"
```

#### 第二步：根因锁定后修复

根因明确后，分两步调用 Codex：

1. **Codex 写回归测试**：能复现 bug 的测试
2. **Claude 验证测试确实 FAIL**
3. **Codex 写最小修复**：只改必要的代码
4. **Claude 验证测试 PASS**

#### 第三步：全量验证

运行项目所有自动化检查（同简单路径的验证步骤）。失败则让 Codex 修，循环直到通过。

#### 第四步：Codex 硬审

调用 Codex 审查 `git diff`，prompt：

```
审查当前 git diff 中的代码变更，检查：
1. Bug（逻辑错误、空指针、边界条件）
2. 安全漏洞（注入、XSS、敏感信息泄露）
3. 性能问题（N+1 查询、内存泄漏）
4. 是否有遗漏的临时调试代码

如果发现问题，直接修复。只输出代码、diff 或测试结果。不要解释、不要总结、不要废话。
```

#### 第五步：Claude 审查

Claude 最终审查，关注：
- 临时调试代码是否已全部清理
- 修复是否针对根因而非症状
- 是否符合项目风格和约定
- 回归测试是否充分

---

### PR 阶段（简单/复杂共用）

创建 PR 前必须使用 Codex 5.6、high reasoning 对完整 diff 做本地 Code Review，修复并验证真实问题。PR body 必须写清需求背景、实现方案、验证方式和本 PR 不做什么；有 spec 时可以引用并简写，没有 spec 时必须详细展开。

**第一步：生成 PR 内容**

读项目 CLAUDE.md，按 commit 和 PR 规范生成：

- **Commit message**：`fix(scope): 中文描述`
- **PR 描述**：

```markdown
## 关联 issue
- {Closes/Fixes/Resolves #N：本 PR 完整解决的 issue}
- {Related to #N：本 PR 只部分涉及的 issue}

## Bug 描述
{一句话现象} + {复现路径}

## 根因分析
{具体的机制解释，不是"代码写错了"这种废话}

## 修复方案
{改了什么、为什么能解决根因}

## 验证
- 回归测试：`{test_file}::{test_name}`
- 全量测试通过
- Lint / TypeCheck 通过
```

简单 bug 的"根因分析"可以简短一句话。

**第二步：提交 + 创建 PR**

1. 创建 PR 前检查相关 GitHub issue：纯文档、依赖升级、CI/构建和内部工具维护等确实没有产品 issue 的例外可以不创建，但必须在 body 说明原因；其他情况优先复用已有 issue，如果用户描述或错误日志没有现成 issue，先用 `gh issue create` 创建一个，再继续创建 PR。
2. 提交所有变更，推送到远程
3. 使用 `gh pr create` 创建 PR（用 `--body-file` 或 heredoc 避免换行符问题）。PR body 必须逐条列出关联 issue：完整解决使用 `Closes #N`、`Fixes #N` 或 `Resolves #N`，相关但未完全解决使用 `Related to #N`；多个 issue 分别列出。
4. BIG issue / 子 issue 场景中，使用 `Related to #N` 追踪尚未完成的主 issue，只用 closing keyword 关闭本 PR 实际完成的子 issue，并说明剩余进度。不得为了自动关闭而错误关闭未完成 issue。
5. PR 创建后如发现遗漏，立即用 `gh pr edit` 补充关联；仅在确实没有产品 issue 的纯文档、依赖升级、CI/构建或内部工具维护 PR 中例外，并在 body 说明原因。

**第三步：babysit**

PR 创建成功后，立即调用 `/babysit-pr {pr_number}` 自动监控。

---

## 重要约定

- 不要修改 `components/ui` 里的代码（shadcn/ui 库）
- 不得修改 Blade Agent 产品运行时 prompt 或代码中的业务提示词，除非用户明确授权；本项目开发规则和 `.claude/skills` 属于研发工作流，可以在最小 diff 和验证后自主维护。
- 禁止直接推 main 分支
