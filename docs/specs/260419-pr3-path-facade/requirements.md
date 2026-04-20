# 需求文档：PR3 路径处理 facade + 提示词约定

## 简介

PR1（Session 三层目录布局）合并后，`user_workspace` 与 `.agent/` 的物理边界已经建立。但路径解析逻辑仍散落在 `tool_host/` 和 `orchestrator/` 下多处（`_path_resolution.py`、`bash._resolve_cwd`、`file_ops._resolve_path`、`prompt._build_cwd_info` 等），调用方各自传入 `user_workspace`、`sandbox_enabled` 等参数，容易出现：

- 新增工具时忘记走统一的边界校验（如 PR1 前的 PDF/docx Read 曾绕过沙盒）
- 沙盒路径字符串（`/workspace/...`）在展示层重复拼接
- `<workspace-info>` 提示词里对 CWD、文件工具路径风格、Bash 独立性的约定缺失，导致 LLM 产出的路径参数风格不一致

本 PR 的目标是在 `host/` 内部建立一个**路径处理 facade**，把"宿主机绝对路径 + 沙盒展示路径 + 边界校验"三件事收敛到单一 API，并同步补齐 `<workspace-info>` 提示词约定。

**不做的事**（原 issue 的一部分内容被砍掉）：

- 不再实现 AST CI 防护脚本。改由 CLAUDE.md 加一条"tool_host/ 下禁止直接 `open()` / `subprocess.*`"规则 + PR review 兜底（理由见阶段 0 讨论：ruff/Pyright 无法优雅实现目录 scoped 的调用禁止，AST 脚本对本项目规模属于过度工程）。
- 不改 `core/protocols/`。`ResolvedWorkspacePath` 只存在于 `host/` 内部，core 保持通用 `Path/str` 签名。

## 关键决策

- **D-01**：`ResolvedWorkspacePath` 为 host 私有数据类，不进 core。core 的 `FileSystem`、`CommandRunner` 协议签名不变。
- **D-02**：facade 唯一合法构造路径通过 `resolve_tool_path()`，该函数承担边界校验；越界抛 `PathOutsideWorkspaceError`。
- **D-03**：`.agent/` 在 `user_workspace` 内部（PR1 布局已确认），skill 路径、artifacts 路径走 facade 不会越界，无需特殊豁免。
- **D-04**：facade 同时提供"宿主机绝对路径"和"沙盒展示路径"两个视图，由 `sandbox_enabled` 决定展示层用哪个。
- **D-05**：砍掉 AST CI 脚本，改为 CLAUDE.md 约定 + review。CLAUDE.md 加一条"tool_host/ 下禁止直接 import subprocess / 调用内建 open()，必须经过 `ctx.runtime.file_system` / `ctx.runtime.command_runner`"。
- **D-06**：`<workspace-info>` 提示词新增两条约定：文件工具路径优先使用相对路径、Bash 独立性；沙盒路径展示保留现状。最终文案在 design 阶段敲定。
- **D-07**：`_path_resolution.py` 的现有 `_resolve_user_path` 函数作为 facade 的内部实现被复用，不重复造核心校验逻辑。
- **D-08**：skill.py 保持不动；`session_skill_root` 不是用户输入路径，不纳入本 PR 的 facade 迁移范围。

## 需求

### 需求 1 - 路径 facade 公共 API

**用户故事：** 作为工具开发者，我想要一个统一的路径解析入口，以便在新增工具时不用重新实现边界校验逻辑。

#### 验收标准

1. 当调用方传入绝对路径、相对路径、`/workspace/...` 形式路径或含 `..` 的路径时，`resolve_tool_path()` 应返回一个 `ResolvedWorkspacePath` 实例。
2. 当传入路径的 realpath 落在 `user_workspace` 外时，`resolve_tool_path()` 应抛出 `PathOutsideWorkspaceError`。
3. 当 `ResolvedWorkspacePath.as_host_path()` 被调用时，系统应返回宿主机上的绝对路径（`pathlib.Path`）。
4. 当 `ResolvedWorkspacePath.as_sandbox_path()` 被调用时，系统应返回形如 `/workspace` 或 `/workspace/<rel>` 的字符串。
5. 当 `ResolvedWorkspacePath.as_display(sandbox=bool)` 被调用时，系统应根据参数返回沙盒展示路径或宿主机展示路径。
6. 当传入含 symlink、中文、空格的路径时，facade 应正确处理并完成边界校验。

### 需求 2 - 现有调用点全部接入 facade

**用户故事：** 作为架构维护者，我想要所有 tool_host 和 orchestrator 中的路径解析调用点走同一个入口，以便未来的边界变更只需改一处。

#### 验收标准

1. 当 Bash 工具收到 `cwd` 参数时，`bash._resolve_cwd` 应调用 `resolve_tool_path()` 而非直接调用 `_resolve_user_path`。
2. 当 File 工具（Read/Write/Edit）收到 `path` 参数时，`file_ops._resolve_path` 应通过 facade 得到 `ResolvedWorkspacePath`。
3. 当 Skill 工具确定 skill 工作目录时，skill.py 不应为了接入 facade 而额外改动；其现有 `session_skill_root` 解析继续保持现状。
4. 当 orchestrator 构建 `<workspace-info>` 提示词时，`prompt._build_cwd_info` 和 `chat._build_prompt` 中的 CWD 展示应通过 facade 的 `as_display()` 或 `to_display_cwd()` 生成，不再手工拼接 `/workspace/...` 字符串。
5. 当 fork 子 agent 被 spawn 时，`_engine_helpers.spawn_fork_agent` 的 CWD 展示字符串应通过 facade 生成。
6. 当通过 grep 搜索 `resolve_tool_path` 时，所有 tool_host 中需要路径解析的调用点都应出现在结果里（覆盖率自检）。

### 需求 3 - `<workspace-info>` 提示词约定补齐

**用户故事：** 作为使用 agent 的用户，我希望 LLM 产出的工具参数路径风格一致、Bash 命令行为可预期，以便调试和审计更容易。

#### 验收标准

1. 当构建 `<workspace-info>` 提示词时，系统应包含"文件操作工具路径参数优先使用相对路径"的约定说明。
2. 当构建 `<workspace-info>` 提示词时，系统应包含"每次 Bash 调用在独立 shell 执行；`cd`/`export` 仅当次命令有效"的说明。
3. 当沙盒启用时，`<workspace-info>` 中的 CWD 展示应使用沙盒路径（如 `/workspace` 或 `/workspace/<rel>`）。
4. 当沙盒关闭时，`<workspace-info>` 中的 CWD 展示应使用宿主机绝对路径。
5. 文案最终版本应在 design 阶段敲定，验收时以 design.md 中确认的文案为准。

### 需求 4 - CLAUDE.md 开发约定补充

**用户故事：** 作为新加入项目的开发者（或 AI coding agent），我希望在 CLAUDE.md 里看到清晰的约定，以便避免绕过 facade。

#### 验收标准

1. 当查看项目根目录的 CLAUDE.md 时，应包含一条"tool_host/ 下禁止直接 `import subprocess` / 调用内建 `open()`；必须通过 `ctx.runtime.file_system` / `ctx.runtime.command_runner`"的开发约定。
2. 约定说明应包含豁免例外（如 `_document_readers.py` 为调用 LibreOffice/antiword 的合法场景；但仍建议通过 `command_runner` 走）。
3. 约定文本应简洁，控制在 5 行以内。

### 需求 5 - 单元测试覆盖

**用户故事：** 作为维护者，我想要 facade 的关键行为有单元测试保护，以便重构时不回归。

#### 验收标准

1. 当运行 `tests/test_host_paths.py` 时，应覆盖以下场景：绝对路径、相对路径、`/workspace/...`、含 `..`、symlink、中文、空格、越界。
2. 当运行现有 `tool_host` 和 `orchestrator` 相关测试时，接入 facade 后所有测试应通过（或根据 facade 行为微调断言）。

## 范围外

- AST/regex CI 脚本（已砍掉，见 D-05）
- `core/protocols/` 签名变更
- 端到端 E2E 测试（验收依赖单元测试 + 手动 TUI 跑一次）
- PR2（BgBash 沙盒化）的任何改动 —— 并行开发于另一 worktree
