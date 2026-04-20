# 技术设计 — SkillPaths 离线部署与 Session 自动注入

## 架构概览

```
┌── TUI cli.py       (--skills A)
│                                  ╲
├── Server app.py    (BLADE_SKILL_PATHS=/b:/c, SKILLS_PATH=/d)
│                                  ╲
│                                   ╲
│                         resolve_skill_source_paths()
│                         → list[Path]  (去重、校验、保序)
│                                    │
│                                    ▼
│                         Engine(skill_source_paths=[...])
│                                    │
│                   ┌────────────────┼────────────────────────┐
│                   ▼                ▼                        ▼
│           SkillRegistry       Sandbox mount          session_sync
│           (多根 _scan)        (全部 readonly)       (按 SkillMeta 拷贝)
│
│           registry_enabled() / normalized_registry_url() 共享 helper
│                    │
│                    ├─ SkillRegistry.search / download / fetch
│                    ├─ server/routes/registry.py
│                    ├─ server/routes/skill_data.py
│                    └─ host/skills/info.py
│
└── POST /api/sessions/{id}/skills:resync
    TUI /skills resync
              ↓
    Engine.resync_session_skills(session_id)
```

## 关键模块改动

### 1. 配置解析（新模块 `host/src/blade_agent/host/skills/source_paths.py`）

新增统一入口，TUI 与 Server 共用：

```python
@dataclass(frozen=True, slots=True)
class SkillSourceConfig:
    source_paths: tuple[Path, ...]
    download_cache_path: Path | None  # 第一个可写根 or BLADE_SKILL_DOWNLOAD_CACHE


def resolve_skill_source_paths(
    *,
    cli_paths: Iterable[Path] = (),
    env_multi: str | None = None,          # BLADE_SKILL_PATHS
    env_single: str | None = None,         # SKILLS_PATH (向后兼容)
    env_download_cache: str | None = None, # BLADE_SKILL_DOWNLOAD_CACHE
    default_relative: Path | None = None,  # agent_env/skills
    repo_root: Path | None = None,
) -> SkillSourceConfig:
    """按 [cli, env_multi, env_single, default] 顺序聚合、去重、保序、校验可读。
    download_cache_path 优先取 env_download_cache；否则取 source_paths 里第一个可写目录；
    都没有时为 None（远程下载将在运行期报明确错误）。"""
```

- 解析规则：`env_multi` 用 `os.pathsep` 切分；空片段跳过
- 校验：每个 Path `.resolve().is_dir()` 否则 `raise RuntimeError("skill source path missing: ...")`
- 去重保序：以 `resolve()` 后的绝对路径为键

### 2. 离线开关 helper（新模块 `host/src/blade_agent/host/skills/registry_url.py`）

```python
def normalized_registry_url() -> str:
    """返回归一化的 SKILL_REGISTRY_URL；空串/未设置统一返回 ''。"""

def registry_enabled() -> bool:
    return bool(normalized_registry_url())
```

**D-06 扫尾清单**（把所有 HTTP 出口接到 helper）：

| 文件 | 现状 | 改动 |
|---|---|---|
| `host/skills/registry.py` | 模块级 `SKILL_REGISTRY_URL = ... or "http://localhost:8010"` | 去掉 fallback，改 `os.environ.get("SKILL_REGISTRY_URL", "")`；所有 HTTP 调用前插 `if not registry_enabled(): return <empty>` |
| `host/skills/info.py` | 直接 `httpx.get(SKILL_REGISTRY_URL + ...)` | 同上，禁用时直接返回 `None` |
| `server/routes/registry.py` | 无条件拼接 URL 代理 | 禁用时 `raise HTTPException(503, "skill registry disabled")` |
| `server/routes/skill_data.py` | 上传/资源多处 `httpx.post/get` | 同上 |

### 3. Engine（host/engine.py）

签名变更（破坏性，向后不兼容）：

```python
def __init__(
    self,
    skill_source_paths: Sequence[Path],   # 原 skills_path: Path
    workspace_path: Path,
    config: EngineConfig,
    *,
    download_cache_path: Path | None = None,
    ...
):
    self._skill_source_paths = tuple(Path(p).resolve() for p in skill_source_paths)
    self._download_cache_path = (
        Path(download_cache_path).resolve() if download_cache_path else None
    )
    # 允许为空：此时仅有内置技能 + 远程下载，与需求 1.4/2.4 的"向后兼容"分支一致
    self._skill_registry = skill_registry or SkillRegistry(
        source_paths=self._skill_source_paths,
        download_cache_path=self._download_cache_path,
    )
```

影响点：
- `create_session()` 追加 `sync_session_skills(user_workspace, self._skill_registry)`
- `self._skills_path` 之前的 sandbox 挂载点（engine.py:807 `skills_root=`）改为挂载 `self._skill_source_paths` 中所有路径（sandbox 接口相应扩展为多路径列表）
- 新增 `resync_session_skills(session_id)` 方法

### 4. SkillRegistry 重构（host/skills/registry.py）

- 构造签名：`SkillRegistry(source_paths: Sequence[Path] = (), *, download_cache_path: Path | None = None, registry_url: str | None = None)`。`skills_path` 兼容别名**仅保留 1 个迭代**：本次 Engine 完全改用 `source_paths`，registry 旧入参走 deprecation warning，下个 PR 清理。
- `SkillMeta` 新增字段 `source_root: Path`（来自哪个根）、`source_dir: Path`（实际源目录绝对路径，即 `source_root / dir_name`）
- `_scan` 改为遍历所有 `source_paths`，每个根内沿用原 `rglob("*.md")` 逻辑
- **冲突检测（修正）**：维护 `alias → SkillMeta` 映射。注册 alias 时，若 alias 已存在且 `existing.source_dir != new.source_dir`（即 alias 已被另一个 skill 实体占用），**无论跨根还是同根**直接 `raise SkillPathConflictError(alias, existing.source_dir, new.source_dir)`。不再用 `source_root` 比较（同根内冲突时 source_root 相同，会漏）。
- 远程下载落盘目标：**不再隐式使用 `source_paths[0]`**。新增独立概念 `download_cache_path`（单一可写目录，由 `resolve_skill_source_paths` 选出第一个可写根；若没有可写根则为 `None`）。`SkillRegistry.download_skill()` 在 `download_cache_path is None` 时抛 `RuntimeError("no writable skill source; configure a writable BLADE_SKILL_PATHS entry or set BLADE_SKILL_DOWNLOAD_CACHE")`。新增可选 env `BLADE_SKILL_DOWNLOAD_CACHE` 允许显式指定缓存目录。

### 5. Session 同步（host/_engine_helpers.py）

替换 `sync_user_skills`，改为按注册结果拷贝，**并维护来源 manifest**：

```python
def sync_session_skills(user_workspace: Path, registry: SkillRegistry) -> list[str]:
    """按 registry 真实注册的 SkillMeta 把源目录内容拷到 session skill_root。
    返回本次写入的 dir_name 列表，调用方负责写入 manifest。"""
    target_dir = user_workspace / ".agent" / "skills"
    target_dir.mkdir(parents=True, exist_ok=True)

    written: list[str] = []
    copied_src: set[Path] = set()
    for meta in registry.all_unique():
        if not meta.source_root:
            continue
        src = meta.source_dir
        if not src.is_dir() or src in copied_src:
            continue
        dest = target_dir / meta.dir_name
        if dest.exists():
            shutil.rmtree(dest)
        shutil.copytree(src, dest)
        written.append(meta.dir_name)
        copied_src.add(src)
    return written
```

**来源 manifest**（关键，解决 resync 误删问题）：

每个 Session 的 `skill_root` 根下维护 `.sources.json`：

```json
{
  "version": 1,
  "synced_from_sources": ["skill-a", "skill-b"],
  "last_sync": "2026-04-19T12:34:56Z"
}
```

`synced_from_sources` 列出的是"来自 `skill_source_paths` 快照"的 dir_name 集合。
其他目录（partner install、`skill_registry.download_skill` 落盘到 session 的远程 skill、用户手动添加）**不**出现在该列表。

`sync_builtin_skills` 保留不动（内置技能独立于用户源）。

### 6. 手动刷新（host/engine.py + server/routes + tui/commands）

- Engine 新增 `resync_session_skills(session_id) -> dict`：
  - 读 `.sources.json` 中的 `synced_from_sources`
  - **仅删除**出现在该列表中的 dir_name（保留 partner install、远程下载落盘、内置技能）
  - 原子替换策略（升级为设计约束；**整个 skill_root 做双目录切换**，不逐目录删改）：
    1. 读旧 `skill_root` 和 `.sources.json`，记录 `preserved = 所有不在 synced_from_sources 中的子目录`
    2. 创建兄弟目录 `{skill_root}.new/`：先把 preserved 目录整体 copytree 过去，再从最新注册结果 copytree 进来
    3. 写入新的 `.sources.json`（在 `.new/` 内）
    4. 将原 `skill_root` rename 为 `{skill_root}.old`（备份）
    5. 将 `.new` rename 为 `skill_root`（**此步骤完成即视为成功**）
    6. 删除 `.old` 备份；删除失败不影响正确性
    7. 任何步骤 5 之前失败：直接 rmtree `.new`，`skill_root` 原状保留；步骤 5 失败（比如 rename 冲突）：把 `.old` rename 回 `skill_root` 回滚
  - 返回 `{"copied": N, "removed": M, "preserved": K}`
- Server 新增路由 `POST /api/sessions/{id}/skills:resync`（放 `server/routes/skills.py`）
  - `skill_source_paths` 为空时返回 `200 {"detail":"no skill source configured","copied":0}`（**非错误**，和需求 3.4 对齐）
- TUI 新增 `/skills resync` 命令（`tui/commands/skills.py`）
- Web 前端 UI 契约（明确到组件）：
  - **两个入口**：按钮（非技术用户友好）+ slash command（熟练用户快捷方式），共用同一 action
  - **按钮位置**：`web/apps/web/src/features/session/SessionSidebar.tsx` 的技能面板区域（已有"已安装技能"列表），在列表标题旁加刷新图标按钮
  - **Slash command**：扩展现有 `web/packages/core/src/components/chat/extensions/skill-mention.ts` 的 suggestion 源，在 `/` 触发菜单里新增"命令"分组
  - **调用**：`apiClient.sessions.resyncSkills(sessionId)` → `POST /api/sessions/{id}/skills:resync`
  - **成功后刷新**：调用 `queryClient.invalidateQueries({ queryKey: ["session-skills", sessionId] })` 触发技能面板重载
  - **错误提示**（toast）：
    - `503 skill registry disabled` → "技能中心未启用，当前为离线模式"
    - `200 {"detail":"no skill source configured"}` → "未配置技能源目录"
    - 网络错 → "技能同步失败，请重试"

### 6.1 Web Slash Command 扩展（`/` 触发的复合菜单）

**现状**：`SkillMention` 插件已经用 `/` 作为 trigger，补全 skill mention pill。

**扩展策略**：不新建插件，改造 `SkillMention` 的 `suggestion.items()` 返回值。原来返回 `SkillSuggestionItem[]`，现在返回一个带 `type` 区分的联合类型：

```ts
type SuggestionItem =
  | { type: "skill"; skillId: string; description: string; local?: boolean }
  | { type: "command"; id: string; label: string; description: string }

// 命令列表常量（以后新增直接在这里加）
const COMMANDS: CommandItem[] = [
  {
    type: "command",
    id: "resync",
    label: "同步技能",
    description: "从配置的技能目录拉取最新内容",
  },
]
```

**渲染**：suggestion popup 组件分两组显示（"命令" / "技能"），命令项前缀图标 `↻`，技能项保持现有样式。

**选中行为分叉**：
- `type: "skill"` → 走 Mention 原生 `command({ editor, range, props })`，插入 pill（**保持现状**）
- `type: "command"` → 不插 pill，改为：
  1. 删除 `range` 内用户输入的 `/xxx` 文本
  2. 调用外部注入的 `onCommand(commandId)` 回调
  3. `ChatInput` 层把 `onCommand` 映射为具体 action（`resync` → 调 `apiClient.sessions.resyncSkills(sessionId)` + toast + invalidateQueries）

**为什么不插 pill**：命令是"立即执行"语义，不是"打算发送带标记的消息"。插了 pill 反而误导用户以为要按回车才触发。

**过滤**：用户输入 `/res` 时，命令和技能同时做 prefix 匹配，命令以 `label` 或 `id` 匹配，技能以 `skillId` 匹配。

**可扩展**：未来新命令只需往 `COMMANDS` 数组加一项 + 在 `ChatInput` 的 `onCommand` 映射里加一个 case。

### 7. TUI wiring（tui/cli.py）

**关键修正**：`--skills` 的 argparse 默认值必须改成 `None`（现状是 `"./agent_env/skills"`，会导致 `args.skills` 永远为真，覆盖优先级），默认路径完全交给 `resolve_skill_source_paths()` 的 `default_relative` 参数注入。

```python
parser.add_argument("--skills", default=None, help="...")  # 从 "./agent_env/skills" 改成 None
...
from blade_agent.host.skills.source_paths import resolve_skill_source_paths

config = resolve_skill_source_paths(
    cli_paths=[Path(args.skills)] if args.skills else (),
    env_multi=os.environ.get("BLADE_SKILL_PATHS"),
    env_single=os.environ.get("SKILLS_PATH"),
    env_download_cache=os.environ.get("BLADE_SKILL_DOWNLOAD_CACHE"),
    default_relative=Path("agent_env/skills"),
    repo_root=_find_repo_root(),
)
engine = Engine(
    skill_source_paths=config.source_paths,
    download_cache_path=config.download_cache_path,
    ...,
)
```

### 8. Server wiring（server/app.py + deps.py）

```python
config = resolve_skill_source_paths(
    env_multi=os.environ.get("BLADE_SKILL_PATHS"),
    env_single=os.environ.get("SKILLS_PATH"),
    env_download_cache=os.environ.get("BLADE_SKILL_DOWNLOAD_CACHE"),
    default_relative=Path("agent_env/skills"),
    repo_root=_find_repo_root(),
)
init_deps(workspace, config)
```

`init_deps` 签名：`def init_deps(workspace: Path, skill_config: SkillSourceConfig)`。内部把 `skill_config.source_paths` 和 `skill_config.download_cache_path` 都传给 `Engine`。

## 文件清单（约 14 个）

| 文件 | 改动类型 |
|---|---|
| `host/src/blade_agent/host/skills/source_paths.py` | 新增 |
| `host/src/blade_agent/host/skills/registry_url.py` | 新增 |
| `host/src/blade_agent/host/skills/registry.py` | 重构：多根扫描、alias 冲突 fail-fast、去 fallback URL、SkillMeta.source_root |
| `host/src/blade_agent/host/skills/info.py` | 套 registry_enabled |
| `host/src/blade_agent/host/engine.py` | 构造签名、create_session、sandbox 多根、resync 方法 |
| `host/src/blade_agent/host/_engine_helpers.py` | 替换 sync_user_skills → sync_session_skills |
| `server/src/blade_agent/server/app.py` | 读 env，调 resolve_skill_source_paths |
| `server/src/blade_agent/server/deps.py` | 签名改为 skill_source_paths |
| `server/src/blade_agent/server/routes/registry.py` | 禁用时 503 |
| `server/src/blade_agent/server/routes/skill_data.py` | 禁用时 503 |
| `server/src/blade_agent/server/routes/sessions.py`（或新 `skills.py`） | 新路由 resync |
| `tui/src/blade_agent/tui/cli.py` | 调 resolve_skill_source_paths |
| `tui/src/blade_agent/tui/commands/skills.py` | 新增 `/skills resync` |
| `web/apps/web/...` | 会话菜单加按钮（具体文件由 Codex 探索） |
| `.env.example` | 新增 `BLADE_SKILL_PATHS=` 示例 + 注释 |
| `docs/DEPLOYMENT-offline.md` | 新增离线部署手册 |
| `CLAUDE.md` | 更新 TUI 启动示例与 skill 模型说明 |
| `tests/test_skill_paths.py` | 扩展：多根扫描、同/跨根冲突、source_root 字段 |
| `tests/test_host_sessions.py` | 扩展：session skill_root 内容与注册一致 |
| `tests/test_offline_registry.py`（新增） | monkeypatch httpx，断言离线全链路零网络 |
| `tests/test_skill_resync.py`（新增） | 刷新命令与 API 行为 |
| `tests/test_server_routes_offline.py`（新增） | registry/skill_data 路由在禁用时返回 503 |

文件数逼近中等改动上限 25，但核心协议未改。

## 测试策略

1. **单元**：`resolve_skill_source_paths` 各种入参组合（全空 / 仅 env / 仅 cli / 冲突目录 / 不存在目录）
2. **单元**：`SkillRegistry` 多根合并列表；跨根冲突 fail-fast；同根冲突 fail-fast（两者统一）
3. **集成**：`Engine.create_session()` 后 `skill_root` 内容 = `registry.all_unique()` 映射（按 dir_name 一一对应）
4. **集成**：`Engine.resync_session_skills()` 前后对比 + 源目录修改后 resync 能拿到新内容
5. **离线全链路**：monkeypatch `httpx.Client.send` 抛错；执行搜索 / 资源拉取 / 上传全部应走 disabled 分支，不触发 send
6. **路由**：`/api/registry/*` 与 `/api/skills/...` 资源路由在 `SKILL_REGISTRY_URL=""` 下返回 `503` 且不出站
7. **TUI**：`cli.py` 解析 `--skills + env` 后 `skill_source_paths` 结果正确
8. **回归**：不设任何 env 时，旧测试全绿（向后兼容 `SKILLS_PATH` 或 `agent_env/skills`）

## 安全 / 运维注意

- `BLADE_SKILL_PATHS` 为运维级配置，指向服务器本地受信目录；不暴露给终端用户
- Skill 目录下可含可执行脚本，注入到 Session 后 Agent 可能执行——与现有本地 Skill 同风险面，无新增
- 离线路由返回 `503` 比静默成功更易排障；前端需处理 `503` 并给出"技能中心未启用"提示
- Resync 原子性已在 §6 升级为设计约束（tmp + rename），不再仅作为测试要求
- Resync 按 `.sources.json` 的 `synced_from_sources` 选择性清除，保留 partner install / 远程下载 / 用户临时技能；测试需显式覆盖"混合场景"

## 附录：方案 2（保留 Registry，去掉 Casdoor）可行性结论

**结论：技术上走得通，但需要 Registry 侧配合，不在本次 PR 范围。**

- blade-agent 侧：Casdoor 未配置时已有本地密码登录降级；本地登录产生的 JWT 通过 `_scoped_registry_token` 作为 Bearer 发给 Registry
- 问题点：Registry 目前验证的是 Casdoor 签发的 token。若改为信任 blade-agent 本地 JWT，需要 Registry 新增一个"可信上游"配置，或放通匿名 `installed_only=false` 的全局搜索
- 降级路径：如仅需"全局公开搜索"功能（不做用户隔离），Registry 可允许未携带 token 的 `/api/skills/search` 请求返回全局结果，blade-agent 侧零改动
- 工作量：Registry 改 1 个 middleware + 配置项；blade-agent 零改动。如推进建议 `gh issue create`。
