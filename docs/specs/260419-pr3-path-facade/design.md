# 技术设计：PR3 路径处理 facade + 提示词约定

## 架构概览

```
┌──────────────────────────────────────────────────────────┐
│ host/paths.py (new — 对 host 内部的唯一路径解析入口)    │
│                                                          │
│   ResolvedWorkspacePath (frozen dataclass, host-private) │
│   resolve_tool_path(raw, *, user_workspace, sandbox)     │
│   to_display_cwd(user_workspace, *, sandbox, rel=None)   │
│   PathOutsideWorkspaceError                              │
└────────────▲─────────────────────────────────────────────┘
             │ 内部复用
             │
┌────────────┴────────────────────┐
│ tool_host/_path_resolution.py   │  保留 _resolve_user_path
│ (facade 调用，单测仍直接覆盖)   │  作为核心边界校验实现
└─────────────────────────────────┘
             ▲
             │ 所有调用点迁移到 host/paths.py
             │
┌────────────┴──────────────────────────────────────────────┐
│ tool_host/bash.py    _resolve_cwd / _display_cwd →  facade │
│ tool_host/file_ops.py _resolve_path            →  facade │
│ orchestrator/prompt.py _build_cwd_info         →  文案更新 │
│ orchestrator/chat.py cwd_display               →  facade │
│ _engine_helpers.spawn_fork_agent cwd=           →  facade │
└────────────────────────────────────────────────────────────┘
```

**核心思路**：把「宿主机绝对路径 + 沙盒展示路径 + 边界校验」三件事封装进 `ResolvedWorkspacePath` 这一个类型。所有 tool provider 拿到的是 `ResolvedWorkspacePath`，要传给 CommandRunner / FileSystem 时调 `.as_host_path()`，要展示给 LLM/UI 时调 `.as_display(sandbox=...)`。不再出现手工拼接 `"/workspace"` 或裸 `str(path)` 的代码。

## 模块与数据结构

### `host/src/blade_agent/host/paths.py`（新增）

```python
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from .tool_host._path_resolution import _resolve_user_path

_SANDBOX_ROOT = "/workspace"


class PathOutsideWorkspaceError(ValueError):
    """Raised when a tool path escapes user_workspace."""


@dataclass(frozen=True, slots=True, eq=False)  # eq=False: 避免值语义比较
class ResolvedWorkspacePath:
    """A path that has already passed the user_workspace boundary check.

    The only legitimate way to construct it is via `resolve_tool_path()`.
    """

    __hash__ = None  # 明确禁止被放进 dict/set 当 key

    _host_path: Path
    _user_workspace: Path

    def as_host_path(self) -> Path:
        """Return the absolute host path (feed to FileSystem / CommandRunner)."""
        return self._host_path

    def as_sandbox_path(self) -> str:
        """Return the `/workspace[/<rel>]` form seen by sandboxed processes."""
        try:
            rel = self._host_path.relative_to(self._user_workspace)
        except ValueError:
            return _SANDBOX_ROOT
        rel_str = rel.as_posix()
        return _SANDBOX_ROOT if rel_str in ("", ".") else f"{_SANDBOX_ROOT}/{rel_str}"

    def as_display(self, *, sandbox: bool) -> str:
        """Return the path to show to LLM / UI given the sandbox flag."""
        return self.as_sandbox_path() if sandbox else str(self._host_path)

    def differs_from(self, other: "ResolvedWorkspacePath") -> bool:
        """Whether this path points to a different host location than `other`."""
        return self._host_path != other._host_path


def resolve_tool_path(
    raw: str,
    *,
    user_workspace: str | Path,
    sandbox_enabled: bool = False,
) -> ResolvedWorkspacePath:
    """Resolve a raw tool path (absolute/relative/`/workspace/...`/with `..`).

    Raises PathOutsideWorkspaceError when realpath escapes user_workspace.
    """
    workspace = Path(user_workspace)
    try:
        host_path = _resolve_user_path(
            raw, user_workspace=workspace, sandbox_enabled=sandbox_enabled
        )
    except ValueError as exc:
        raise PathOutsideWorkspaceError(str(exc)) from exc
    from os.path import realpath

    return ResolvedWorkspacePath(
        _host_path=host_path,
        _user_workspace=Path(realpath(workspace)),
    )


def to_display_cwd(
    user_workspace: str | Path,
    *,
    sandbox_enabled: bool = False,
) -> str:
    """Format a cwd display string for `user_workspace` itself.

    Lightweight: does NOT re-run `realpath` or boundary check — callers are
    expected to pass an already-resolved Path (typically `SessionManager.user_workspace(...)`).
    """
    if sandbox_enabled:
        return _SANDBOX_ROOT
    return str(Path(user_workspace))
```

**关键点：**

- `ResolvedWorkspacePath` **保持 host 私有**：不在 `core/protocols/` 出现，不进任何跨模块 API。
- 核心校验复用 `_path_resolution._resolve_user_path`，不重造。
- `PathOutsideWorkspaceError` 是 `ValueError` 子类，保证现有 `except ValueError` 的兼容性。
- `@dataclass(frozen=True, slots=True, eq=False)` + `__hash__ = None`：保留只读约定，同时明确禁止值语义比较和哈希误用。

### `_path_resolution.py`（保持不变）

保留现有 `_resolve_user_path()` 作为 facade 的内部实现。`tool_host/` 下不再直接 import 这个模块，只 import `host.paths`。

## 调用点迁移清单

| 位置 | 现状 | 迁移为 |
|---|---|---|
| `tool_host/bash.py:43-51` `_resolve_cwd` | 调 `_resolve_user_path` 返回 `str` | 调 `resolve_tool_path`, 返回 `ResolvedWorkspacePath` |
| `tool_host/bash.py:85-96` `_display_cwd` | 手工拼接 `/workspace/<rel>` | **删除**，改用 `ResolvedWorkspacePath.as_display(sandbox=...)` |
| `tool_host/bash.py:54-59` `_cwd_differs` | `Path(a).resolve() != Path(b).resolve()` | **删除**，改用 `ResolvedWorkspacePath.differs_from()` 比较两个已解析的实例 |
| `tool_host/bash.py:175` | `_resolve_cwd(...)` 返回 str | 返回 `ResolvedWorkspacePath`，调 `.as_host_path()` 给 CommandRunner，`.as_display(sandbox=)` 给 payload；root 也用 facade 得到 `ResolvedWorkspacePath` 后比较 |
| `tool_host/file_ops.py:95-96` `_resolve_path` | 调 `_resolve_user_path` 返回 str | 调 `resolve_tool_path`，返回 `ResolvedWorkspacePath`；调用方 `.as_host_path()` |
| `tool_host/file_ops.py:178-206` `_validate_planning_write_path` | 内部直接调 `_resolve_user_path`（第 191 行） | 改调 `resolve_tool_path`，`except ValueError` → `except PathOutsideWorkspaceError` |
| `tool_host/file_ops.py:447/507/580/669/693` | `_resolve_path(...)` 拿 str | 调 facade 拿 `ResolvedWorkspacePath`，按需转 str |
| `orchestrator/prompt.py:188-206` `_build_cwd_info` | cwd 是 str 参数 | **签名不变**（仍接受 str cwd + `sandbox_enabled`）；只更新文案（见下），不引入新的路径解析逻辑 |
| `orchestrator/chat.py:183-199` 图片附件路径 | 自建严格边界：禁止绝对路径 + 禁止 `..` | **保持不动**。业务语义（markdown 内嵌相对路径）与 facade 的"只要不越界"语义不等价，强行统一会放宽边界 |
| `orchestrator/chat.py:832` `cwd_display` | `"/workspace" if sandbox else str(session_dir)` | `to_display_cwd(session_dir, sandbox_enabled=self._sandbox_enabled)` |
| `_engine_helpers.py:214` fork cwd | `"/workspace" if sandbox_enabled else str(user_workspace)` | `to_display_cwd(user_workspace, sandbox_enabled=sandbox_enabled)` |

### skill.py 的处理

调研结论：`tool_host/skill.py` 里的 `session_skill_root` 来自 `SessionManager.skill_root(session_id)` 返回的 `Path`，**不是用户输入**，不需要边界校验。`_session_workspace` 在 resolver 未配置时有 `context.cwd`-based fallback（已打 `logger.debug` 警告的遗留代码），本 PR 不涉及。**skill.py 不需要改动**（修正 requirements 中 D-08 的描述）。

### chat.py 图片附件路径的处理

**保持现有严格解析逻辑不动**（chat.py:183-199 拒绝绝对路径和 `..`）。这是业务语义上的专用解析器——markdown 内嵌图片只应为相对路径，`a/../b.png` 这类即使最终不越界也不该被接受。facade 的"只要不越界"语义会把它放宽，因此不走 facade。

## `<workspace-info>` 提示词约定（最终文案）

沙盒启用时：

```
<workspace-info>
当前工作目录: {cwd_display}
Bash 命令在 Docker 沙盒内执行，`pwd` 会返回 `{cwd_display}`，这是正常现象。
文件操作工具（Read、Write、Edit、Ls、Grep 等）的路径参数优先使用相对路径（如 `./subdir/file.md`）。
每次 Bash 调用在独立 shell 中执行：`cd`、`export`、shell 函数定义等只在当次命令有效，下次调用会重置到工作目录。若需在特定子目录执行命令，请通过 Bash 的 `cwd` 参数传入绝对路径。
</workspace-info>
```

沙盒关闭时：

```
<workspace-info>
当前工作目录: {cwd_display}
文件操作工具（Read、Write、Edit、Ls、Grep 等）的路径参数优先使用相对路径（如 `./subdir/file.md`）。
每次 Bash 调用在独立 shell 中执行：`cd`、`export`、shell 函数定义等只在当次命令有效，下次调用会重置到工作目录。若需在特定子目录执行命令，请通过 Bash 的 `cwd` 参数传入绝对路径。
</workspace-info>
```

**变化点**（对比现状）：
- 保持文件工具优先相对路径的单一主推规范（避免"绝对路径" vs "相对路径也兼容"的自相矛盾）
- 新增「Bash 独立性」一句，并顺带说明"切换工作目录用 `cwd` 参数"（配合 facade 下 cwd 变更语义）

## CLAUDE.md 新增约定

在 CLAUDE.md「关键约定」章节末尾加一段：

```markdown
- **`host/tool_host/` 下禁止直接 IO/进程调用**：禁止 `import subprocess`、调用内建 `open()`、`Path.read_*/write_*`、`asyncio.create_subprocess_*` 等。路径解析必须通过 `host/paths.py` 的 `resolve_tool_path()`，文件读写通过 `ctx.runtime.file_system`，命令执行通过 `ctx.runtime.command_runner`。`_document_readers.py` 因调用 LibreOffice/antiword 是临时例外，后续应迁移到 `command_runner`。
```

## 测试策略

### 新增：`tests/test_host_paths.py`

- `resolve_tool_path` 场景矩阵：
  - 绝对路径（沙盒开/关）
  - 相对路径
  - `/workspace` 和 `/workspace/sub`（仅沙盒开启时被识别）
  - 含 `..` 但不越界
  - 含 `..` 且越界 → 抛 `PathOutsideWorkspaceError`
  - symlink 指向 workspace 内 → 通过
  - symlink 指向 workspace 外 → 抛错
  - 中文、空格路径
- `as_sandbox_path` 针对 root、子目录、深层子目录
- `as_display(sandbox=True/False)` 两种模式
- `to_display_cwd(relative="subdir")`

### 修改：现有测试

- `tests/test_bash_tool.py`：payload 里 `cwd`/`cwd_reset` 字段的断言不变（facade 生成的字符串与现 `_display_cwd` 输出一致）
- `tests/test_file_ops.py`：断言路径不变
- `tests/test_prompt_builder.py`：新文案匹配（新增两条约定的关键词断言）
- 手动验证：`python -m blade_agent.tui --workspace ./workspace`，启动一个沙盒会话 + 一个非沙盒会话，看 `<workspace-info>` 文案。

### 不做

- AST/regex CI 脚本（D-05）
- 端到端自动化 E2E

## 风险与缓解

| 风险 | 缓解 |
|---|---|
| `ResolvedWorkspacePath` 是 host 私有但 tool provider 签名返回它，疑似泄露到 core | tool provider 只在内部函数用，`call_tool` 边界仍返回 `ToolResult`，core 协议不变 |
| facade 加载 `_resolve_user_path` 的 import path（`from .tool_host._path_resolution import _resolve_user_path`）反向依赖 | 可接受：`tool_host` 是 host 子包，host 内部相互 import 合法；未来可把 `_path_resolution` 下沉到 `host/paths.py` 内部函数，本 PR 不做 |
| 现有测试断言文案 → 新增两条提示词约定会打破 | 在对应测试中同步更新断言 |
| `_document_readers.py` 仍直接用 subprocess | 本 PR 不强制迁移，在 CLAUDE.md 注明是临时例外；新 issue 跟进迁移到 `command_runner` |

## 实施顺序

1. 新增 `host/paths.py` + `tests/test_host_paths.py`，单测通过
2. 迁移 `tool_host/bash.py`：`_resolve_cwd` + `_display_cwd` → facade，跑 bash 相关测试
3. 迁移 `tool_host/file_ops.py`：`_resolve_path` + 所有调用点，跑 file_ops 相关测试
4. 迁移 `orchestrator/prompt.py:_build_cwd_info` + 新增两条约定文案，更新 prompt_builder 测试
5. 迁移 `orchestrator/chat.py` cwd_display + 图片附件路径
6. 迁移 `_engine_helpers.py:spawn_fork_agent` cwd
7. CLAUDE.md 增加约定段落
8. 全量 `uv run pytest` + `uv run ruff check` + 手动 TUI 冒烟

## 对外接口契约

- `host/paths.py` 暴露的公共符号：`ResolvedWorkspacePath`、`resolve_tool_path`、`to_display_cwd`、`PathOutsideWorkspaceError`
- `_path_resolution._resolve_user_path` 保留（facade 内部复用 + 现有直接调用者逐步迁移，本 PR 完成 `tool_host/` 内部迁移）

## 不动的东西

- `core/protocols/execution.py` 的 `FileSystem`、`CommandRunner` 签名
- `SessionManager` 的目录结构 API
- `LocalExecutionRuntime`、`SandboxProvider` 内部实现
- `sandbox/docker.py` 中的容器路径常量
