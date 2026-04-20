# 实现反思：PR3 路径处理 facade

## 结论

本次实现主线是对的：`host/paths.py` 已经把 tool path 的边界校验、宿主路径视图和沙盒展示视图收敛到了统一入口，`bash.py`、`file_ops.py`、`chat.py`、`_engine_helpers.py` 的主要调用点也都已经迁移完成。

复查后确认有 4 个需要修正的点：1 个真实运行时风险、1 个 facade API 偏差、1 个 spec 范围漂移、1 个测试断言缺口。它们都已分别修复并单独提交。

## 已修问题

### 1. `ResolvedWorkspacePath` 仍然可哈希，风险缓解没有真正落地

- 原实现只用了 `@dataclass(frozen=True, slots=True, eq=False)`。
- 但 `eq=False` 不会让实例自动变成不可哈希；对象仍可按 identity 进入 `dict` / `set`。
- 这与 review.md 中“避免被误用为 cache key / 集合元素”的目标不一致。

**修复：**

- 在 `ResolvedWorkspacePath` 上显式设置 `__hash__ = None`。
- 在 `tests/test_host_paths.py` 增加回归测试，确保 `hash(resolved)` 抛 `TypeError`。

### 2. `to_display_cwd()` 语义过重，重复调用 resolver

- review.md 已明确该 helper 应是“轻量 display helper”，不应重跑 `realpath` / 边界校验。
- 实际代码却又调了一次 `resolve_tool_path()`，等于把 display helper 做成了第二个 resolver。
- 同时 `BashToolProvider.__init__()` 还保留了不再生效的 `sandbox_workspace_path` 参数，形成一个假的可配置项。

**修复：**

- `to_display_cwd()` 改为纯展示函数：直接基于 `user_workspace` 和可选 `rel` 生成 host/sandbox 展示字符串。
- 新增测试，monkeypatch 掉 `resolve_tool_path()` 后验证 `to_display_cwd()` 仍能工作，锁住“不再二次解析”的语义。
- 删除 `BashToolProvider.__init__()` 中未使用的 `sandbox_workspace_path` 参数。

### 3. spec 文档没有跟上 scope reduction

- `requirements.md` 仍保留了“绝对路径偏好”和“skill.py 接入 facade”两项旧表述。
- `design.md` 的总览图也还写着 `prompt.py -> facade`、`chat.py image_attach -> facade`，与正文的最终方案不一致。
- `review.md` 里对 dataclass 风险的处置也少了 `__hash__ = None` 这一层。

**修复：**

- 对齐 `requirements.md` 的 D-06、D-08 和对应验收标准：
  - 文件工具路径优先相对路径；
  - skill.py 不纳入本 PR 迁移范围。
- 对齐 `design.md` 的架构总览、调用点说明和数据结构片段。
- 对齐 `review.md` 对哈希风险的处置记录。

### 4. 提示词测试没有真正覆盖新增约定

- `tests/test_orchestrator_prompt.py` 原先只断言了 `cwd`、`pwd`、`Docker 沙盒` 这些旧内容。
- 本 PR 新增的两条约定是“文件工具路径优先相对路径”和“每次 Bash 调用在独立 shell 中执行”，但测试没有锁住。

**修复：**

- 在沙盒/非沙盒两个测试里都补上这两条约定，以及“通过 Bash 的 `cwd` 参数传入绝对路径”的断言。

## 调用点覆盖复查

针对 `main..HEAD` 和当前修复后的代码，复查结果如下：

- `tool_host/` 下的 `_resolve_user_path` 直接调用已经收敛到：
  - `host/tool_host/_path_resolution.py` 自身；
  - `host/paths.py` 内部复用。
- 本 PR diff 涉及的 `bash.py`、`file_ops.py` 已全部改走 `resolve_tool_path()`。
- `chat.py` 和 `_engine_helpers.py` 的 cwd 展示已统一改走 `to_display_cwd()`。
- 未发现新的手工 `"/workspace"` 展示拼接残留；现存的 `"/workspace"` 只出现在：
  - `host/paths.py` 的常量定义；
  - prompt 文案 / 测试断言；
  - 与容器挂载契约直接相关的其他模块和测试。
- 未发现新的 `ResolvedWorkspacePath` 被当作 `dict key` / `set element` 的使用点。

## 测试覆盖复查

`tests/test_host_paths.py` 现在覆盖了以下关键路径：

- 相对路径、宿主机绝对路径、沙盒 `/workspace/...` 输入
- `..` 不越界与越界
- symlink 指向工作区内 / 外
- 中文、空格路径
- `as_display()` 双模式
- `to_display_cwd()` 的 root / subdir / 纯展示 helper 语义
- `ResolvedWorkspacePath` 不可哈希

仍然刻意不测的内容：

- `chat.py` 图片附件解析不走 facade，它保留独立的“仅允许相对路径、禁止 `..`”业务语义，测试应继续由 chat 侧自身覆盖。
- `skill.py` 的 fallback resolver 分支不是本 PR 范围；若未来要收紧，需要单开 issue。

## 刻意保留的现状

- **保留 `tool_host/_path_resolution.py`**：本 PR 只做 facade 封装，不删除底层校验实现，避免越界逻辑重写。
- **保留 `chat.py` 图片附件严格解析器**：这是更严格的业务规则，不应被 facade 的“只要不越界即可”语义放宽。
- **保留 `prompt.py` 只消费 display string 的职责边界**：cwd 的解析与展示生成留在调用方，prompt builder 只负责拼接文案。
- **保留 `skill.py` 现状**：`session_skill_root` 不是用户输入路径，本 PR 不为“统一而统一”地把它硬接进 facade。

## 最终验证

已执行并通过：

- `uv run pytest tests/test_host_paths.py tests/test_bash_sandbox_cwd.py tests/test_file_ops_path_resolution.py tests/test_orchestrator_prompt.py tests/test_orchestrator_chat.py -x`
- `uv run ruff check host/src/blade_agent/host/paths.py host/src/blade_agent/host/tool_host/bash.py host/src/blade_agent/host/tool_host/file_ops.py host/src/blade_agent/host/orchestrator/`
