# PR1 技术设计 - Session 新布局 + 跨 Session 隔离

## 范围

仅 PR1：新目录布局 + host-only / agent-visible 分类迁移 + tool/server 边界对齐 + B-2（fork prompt）+ B-3（文档越权）+ Skill 路径解耦。

不含 BgBash（PR2）、路径 facade + AST CI + 提示词约定（PR3）。

## 目标布局

```
workspace/<session_id>/
  ├── workspace/           ← user_workspace（唯一的沙盒/工具边界）
  │   ├── (用户文件)
  │   └── .agent/
  │       ├── skills/
  │       └── artifacts/
  └── .blade/              ← host-only（物理在 user_workspace 外）
      ├── history/
      ├── forks/
      └── trace/
```

### 核心简化

- **沙盒 Docker 单卷挂载**：`<session>/workspace → /workspace`，`.agent/` 随挂载自动出现，`.blade/` 物理不在挂载范围
- **工具边界规则单一**：`realpath(path)` 必须在 `user_workspace` 内
- **无需 "session_root 减去 .blade" 的复合规则**

## SessionManager 接口

```python
class SessionManager:
    def session_root(self, id: str) -> Path:
        return self._workspace / id

    def user_workspace(self, id: str) -> Path:
        return self.session_root(id) / "workspace"

    def agent_meta_dir(self, id: str) -> Path:
        return self.user_workspace(id) / ".agent"       # ← 在 workspace 内

    def blade_meta_dir(self, id: str) -> Path:
        return self.session_root(id) / ".blade"         # ← 在 workspace 外

    def skill_root(self, id: str) -> Path:
        return self.agent_meta_dir(id) / "skills"

    def artifacts_dir(self, id: str) -> Path:
        return self.agent_meta_dir(id) / "artifacts"

    def history_dir(self, id: str) -> Path:
        return self.blade_meta_dir(id) / "history"
```

### 错误类型
```python
class LegacySessionLayoutError(RuntimeError): ...
```

### 懒检测
`is_legacy_layout(id)`：若缺 `workspace/`、`workspace/.agent/skills`、`workspace/.agent/artifacts`、`.blade/history` 任一即 legacy。SessionIndex 列表结果带 `legacy` 字段。`assert_modern_layout(id)` 在 resume/chat/get_messages 前调用。

## 边界校验

单一 helper（PR1 内以 inline 函数提供；PR3 收敛到 `host/paths.py`）：

```python
def _resolve_user_path(
    raw: str,
    *,
    user_workspace: Path,
    sandbox_enabled: bool,
) -> Path:
    """解析用户传入路径为 host 绝对路径，强制在 user_workspace 内。"""
    path = Path(raw)
    if path.is_absolute():
        if sandbox_enabled:
            # /workspace/... alias 翻回宿主 user_workspace
            if path == Path("/workspace") or Path("/workspace") in path.parents:
                rel = path.relative_to("/workspace")
                candidate = user_workspace / rel
            else:
                candidate = path
        else:
            candidate = path
    else:
        candidate = user_workspace / path

    resolved = Path(os.path.realpath(candidate))
    user_ws_resolved = Path(os.path.realpath(user_workspace))
    try:
        resolved.relative_to(user_ws_resolved)
    except ValueError as exc:
        raise ValueError(
            f"path '{raw}' must stay within user_workspace"
        ) from exc
    return resolved
```

### 关键点
- `.agent/` 在 user_workspace 内，自动允许访问
- `.blade/` 在 user_workspace 外，realpath 校验自动拒绝
- symlink 由 `os.path.realpath` 展开，防绕过

## Sandbox 单卷挂载

### host/sandbox/docker.py
- Docker 挂载：**仅 `<session>/workspace → /workspace`**（删除原 session_dir 整挂，也无需 `.agent` 额外卷）
- Sandbox root 参数改为接受 `user_workspace`（`<session>/workspace/`）
- `normalize_path` / `resolve_path` 以 `user_workspace` 为基准

### host/sandbox/sandbox.py、local.py
- 对齐 `user_workspace` 为 sandbox root

### host/engine.py
- `_create_sandbox_provider()` 构造 Sandbox 时传入 `user_workspace`
- `ToolCallContext.cwd` 初始化为 `user_workspace`

## Tool provider

### host/tool_host/file_ops.py
- `_resolve_path()` 调 `_resolve_user_path()`，base = `user_workspace`
- **删除 `_resolve_document_path()`**，文档读取走 `_resolve_path()`（修 B-3）
- 普通 Read/Write/Ls 全部统一

### host/tool_host/bash.py
- `_resolve_cwd()` 调 `_resolve_user_path()`，base = `user_workspace`
- `/workspace/...` alias 回译到宿主 `user_workspace`

### host/tool_host/skill.py
- session skill 根改为 `SessionManager.skill_root(id)`（不再依赖 `runtime.workspace_root`）
- Skill 进程注入：
  - `cwd = user_workspace`
  - `SESSION_DIR = user_workspace`（与 cwd 一致）
  - **新增 `SKILL_STATE_DIR = .agent/skills/<name>`**（由 host 决定，不复用 session_dir）

### host/execution/{local,session_runtime,langchain_runner}.py
- 沿 `SessionExecutionRuntime` 向 `LocalExecutionRuntime` 注入 `user_workspace`（作为 sandbox root）
- skill 执行时按上述注入环境

## Host-only 子系统迁移

| 子系统 | 旧路径 | 新路径 | 文件 |
|---|---|---|---|
| HistoryStore | `<session>/*.jsonl` | `<session>/.blade/history/*.jsonl` | `host/sessions/history.py`、`manager.py` |
| Skill 副本 + 状态 | `<session>/.agent/skills/` | `<session>/workspace/.agent/skills/` | SessionManager.skill_root + skill.py 注入 |
| 压缩 artifacts | `<session>/artifacts/` 或未分 | `<session>/workspace/.agent/artifacts/` | 压缩模块 |
| Fork 映射 | 若有 | `<session>/.blade/forks/` | `host/_engine_helpers.py` |

## Fork prompt 修复（B-2）

`host/_engine_helpers.py:spawn_fork_agent()` 调 `build_prompt()` 时补 `cwd` 与 `sandbox_enabled`：
```python
child_prompt = prompt_builder.build_prompt(
    ...,
    cwd=("/workspace" if sandbox_enabled else str(user_workspace)),
    sandbox_enabled=sandbox_enabled,
)
```

## Server 文件 API

`server/routes/sessions.py`：
- `_resolve_sandbox_path()` / `get_session_sandbox()` 基准 = `user_workspace`
- 边界规则：realpath 在 user_workspace 内
- 访问 `.blade/`（因为在 user_workspace 外）自动被拒，返回 403
- ls 在 user_workspace 列目录时可以看到 `.agent/`（允许）

## 测试

### 新增
- `tests/test_session_layout.py`：接口 + 布局 + legacy 检测 + HistoryStore 落点
- `tests/test_session_isolation.py`：跨 session 文本/PDF/docx 拒绝；`.blade/` 访问拒绝
- `tests/test_fork_prompt_cwd.py`：fork 子 agent prompt
- `tests/test_skill_paths.py`：skill SKILL.md 可 Read；skill 状态写 `.agent/skills/<name>/`
- `tests/test_compaction_artifacts.py`：artifacts 落 `.agent/artifacts/` 可 Read
- `tests/test_server_files_boundary.py`：server API 拒 `.blade/`；允许 `.agent/`

### 既有适配
- `test_skill_sandbox_integration.py`：skill session_dir = user_workspace；skill_state_dir = `.agent/skills/<name>`
- `test_sandbox_docker_provider.py`：Docker 单卷挂载
- `test_bash_sandbox_cwd.py`、`test_file_ops_path_resolution.py`：新布局 fixture

## 安全

1. `.blade/` 由 "Docker 不挂载 + File/Bash 边界校验" 双重隔离。
2. `realpath` 展开 symlink 防 `ln -s ../.blade/history/foo` 类绕过。
3. Skill 进程 CWD 在 `user_workspace`，所有 skill IO 经 realpath 校验。

## 涉及文件（预估 13-15）

### 新增测试
- `tests/test_session_layout.py`
- `tests/test_session_isolation.py`
- `tests/test_fork_prompt_cwd.py`
- `tests/test_skill_paths.py`
- `tests/test_compaction_artifacts.py`
- `tests/test_server_files_boundary.py`

### 修改
- `host/sessions/manager.py`、`index.py`、`history.py`
- `host/sessions/__init__.py`（导出 `LegacySessionLayoutError`）
- `host/engine.py` — sandbox 构造 + cwd 注入
- `host/_engine_helpers.py` — fork prompt + fork 映射
- `host/_engine_skills.py`（若涉及）
- `host/tool_host/bash.py`
- `host/tool_host/file_ops.py`
- `host/tool_host/skill.py`
- `host/execution/session_runtime.py`
- `host/execution/local.py` — skill 注入
- `host/execution/langchain_runner.py` — SKILL_STATE_DIR 注入
- `host/sandbox/sandbox.py`、`docker.py`、`local.py`
- `host/sessions/context_builder.py` 或压缩模块（artifacts 落点）
- `host/orchestrator/chat.py` — cwd_display
- `server/routes/sessions.py`

## Mermaid

```mermaid
flowchart TD
    subgraph session_root[session_root/]
        direction LR
        subgraph UW[workspace/ · user_workspace]
            U[用户文件]
            A[.agent/<br/>skills + artifacts]
        end
        B[.blade/<br/>history + forks + trace]
    end
    Agent[Agent / Skill] -->|Read/Write/Bash| UW
    Docker[Docker Sandbox] -->|单卷挂载 /workspace| UW
    Agent -. 拒绝 .-x B
    Docker -. 看不见 .-x B
    Host[Host internal] --> UW
    Host --> B
```

## 行数守则
所有文件保持 < 900 行。
