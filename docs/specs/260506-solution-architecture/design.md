# 技术设计文档

> 本文中“AGENTS.md.j2 进入 system prompt”的部分已被 [Prompt / Context Assembly](../260817-prompt-context-assembly/) 取代；当前渲染正文进入 `agent-instructions` User Context。Solution 架构的其余历史决策保留不变。

> 与 [requirements.md](./requirements.md) 配套使用，决策编号 D-XX 沿用需求文档定义。

## 1. 架构概览

### 1.1 顶层概念关系

```
session
  ├── solution_id?  (互斥)  → SolutionRegistry → Solution (新增)
  └── template_id?  (互斥)  → TEMPLATES dict   → SessionTemplate (废弃)
```

- 一个 session 行只能持有 `solution_id` 或 `template_id` 之一（D-02、D-10）
- 两路径在 `Engine.create_session` / `SessionManager.load_session` / `ChatOrchestrator` 处分叉
- 普通默认 chat 保留"无 solution"路径；客户端不传任何 ID 时，后端创建 `solution_id=NULL` / `template_id=NULL` 的普通会话
- 历史 `template_id=default` 或 `solution_id=default` 的行通过 LegacyResolver 兼容为普通 chat；历史 `template_id=skill_editor` 映射到 `skill_editor` Solution 加载

### 1.2 模块分布（沿用现有 monorepo 结构）

```
core    无新增（ModeSpec 不动）
host
├── solutions/                                  ← 新增模块
│   ├── __init__.py
│   ├── model.py                                Solution dataclass
│   ├── manifest.py                             solution.yaml 解析与校验（pydantic 或手写）
│   ├── prompt_renderer.py                      Jinja2 编译 + 渲染
│   ├── skill_sync.py                           sync_solution_skills() 单函数（复用现有拷贝原语）
│   ├── init_runner.py                          init/run.sh 执行（120s 超时）
│   ├── legacy_resolver.py                      template_id → solution_id 白名单映射
│   ├── registry.py                             SolutionRegistry：扫描 + 缓存编译产物
│   └── builtin/
│       ├── default/{solution.yaml}
│       └── skill_editor/{solution.yaml, AGENTS.md.j2, skills/...}
├── sessions/templates/_registry.py             移除 DEFAULT、SKILL_EDITOR；保留 VIBE_CODING、SHIP_ATTACK
├── sessions/index.py                           ALTER TABLE 新增 solution_id；读写带列；写入校验互斥
├── sessions/manager.py                         create / load 分两路径；调 sync_solution_skills + InitRunner
├── orchestrator/prompt.py                      Solution 分支：仅替换 template.prompt 部分（其余拼接保留）
├── orchestrator/chat.py                        替换硬编码 TEMPLATES[...] 引用；走 ResolvedTopLevel
└── engine.py                                   装配 SolutionRegistry；create_session 增防御校验

server
├── routes/sessions.py                          CreateSessionRequest 加 solution_id；互斥校验；GET 返回
└── routes/solutions.py                         新增：GET /api/solutions

web
├── packages/core/src/api/                      schemas / TS 类型加 solution_id
├── packages/core/src/types/solution.ts         新增 Solution 类型
├── apps/web/src/App.tsx                        新增 /sol/:solutionId/sess/:sessionId
├── apps/web/src/pages/HomePage.tsx             加 Solution Launcher 区块（保留现有输入框入口）
└── apps/web/src/layouts/                       新增 SolutionShell + DefaultLayout + SkillEditorLayout
```

## 2. 数据流

### 2.1 创建 Solution session

```
前端点击 Solution 卡片
  ↓ POST /api/sessions { solution_id: "skill_editor" }
server.routes.sessions.create_session
  ↓ pydantic 互斥校验（solution_id × template_id × primary_skill_id）
  ↓ engine.create_session(solution_id=...)
Engine.create_session
  ├─ 防御性互斥校验（再做一次，因为 TUI / 内部调用可绕过 server）
  ├─ SolutionRegistry.get(solution_id) → Solution
SessionManager.create_session
  ├─ 1. SessionIndex.create(...)（写表，带 solution_id；写入前再校验互斥）
  ├─ 2. 创建 workspace 与 .agent/ 目录
  ├─ 3. solutions.skill_sync.sync_solution_skills(workspace, solution, skill_registry)
  │      把 builtin/skill_editor/skills/<id>/ + manifest.imported_skills 拷到
  │      <session>/workspace/.agent/skills/<skill_id>/
  │      v3 中按 BizRole role.yaml 的 local_skills/imported_skills 选择性拷贝
  ├─ 4. solutions.init_runner.run() 若存在 init/run.sh
  │      env: WORKSPACE_DIR=<workspace>, SOLUTION_DIR=<source_dir>  cwd=workspace  timeout=120s
  └─ 5. 返回 SessionInfo（含 solution_id）
```

### 2.2 运行 Solution session（每轮 LLM 调用）

```
ChatOrchestrator._run_chat
  ↓
ResolvedTopLevel = LegacyResolver.resolve(session_info.solution_id, session_info.template_id)
  ↓
PromptBuilder.build(...)
  ├─ base_prompt（不变）
  ├─ template_or_solution_prompt：
  │     若 ResolvedTopLevel.kind == "solution":
  │         SolutionPromptRenderer.render(compiled_template, ctx)
  │     否则：
  │         template.prompt（现有字符串）
  ├─ mode.prompt（不变）
  ├─ skills_prompt（不变）
  ├─ memory / cwd / date / compaction（全部不变）
  └─ 拼接 system message
  ↓
ToolRegistry 装配：
  ├─ 若 solution: 不向 Agent 暴露 SearchSkillsTool（D-09）
  └─ 否则沿用现有 _build_mode_tool_registry（含 template.extra_tools）
```

### 2.3 加载/恢复 session

```
SessionManager.load_session(session_id)
  ↓ 读 sessions 行
  ↓ ResolvedTopLevel = LegacyResolver.resolve_for_db(row.solution_id, row.template_id)
    state diagram:
      solution_id 非空且不是 default, template_id 空 → kind=solution
      solution_id=default, template_id 空             → kind=template(default)（兼容旧数据）
      solution_id 空,   template_id=default           → kind=template(default)
      solution_id 空,   template_id=skill_editor      → kind=solution(skill_editor)
      solution_id 空,   template_id ∈ TEMPLATES（vibe_coding / ship_attack）→ kind=template
      solution_id 空,   template_id 是其他陌生值                → kind=template(default), 记录 warning
      solution_id 空,   template_id 空                          → kind=template(default)
      solution_id 非空, template_id 非空                        → raise CorruptedSessionError
  ↓ 按 ResolvedTopLevel 路径装配
```

> **注意**：`resolve_for_db` 和 `resolve_for_create` 是两个函数。`resolve_for_create` 不允许 fallback default，未知 ID 直接 4xx；只有 DB 读取场景允许 fallback。

## 3. 关键模块设计

### 3.1 Solution 数据模型

```python
# host/solutions/model.py
from dataclasses import dataclass
from pathlib import Path
import jinja2

@dataclass(frozen=True)
class Solution:
    id: str
    name: str
    version: str
    layout_type: str                    # 枚举：skill-editor / default
    description: str = ""
    initial_mode: str | None = None     # planning / executing
    initial_message: str | None = None
    imported_skills: tuple[str, ...] = ()
    source_dir: Path = ...              # 内置目录绝对路径（runtime 读取此处）
    compiled_template: jinja2.Template = ...   # 注册时 from_string 完成
```

### 3.2 SolutionRegistry

- **扫描时机**：`Engine.__init__` 阶段调用 `SolutionRegistry.scan_builtin()`
- **扫描路径**：`host/src/blade_agent/host/solutions/builtin/`（用 `importlib.resources` 定位）
- **加载逻辑**：每个目录必须读 `solution.yaml`；如存在 `AGENTS.md.j2` 则编译为 Solution 附加提示词，否则使用空模板
  - Solution 编译失败 → 仅记录到 `invalid_solutions: dict[id, error]`，**不阻断普通 chat 启动**；该 Solution 不出现在 `list_all()`，创建该 ID 时返回 5xx
  - manifest 中含 `system_prompt:` 字符串 key → 视为开发错误直接报错
  - `imported_skills` 中 ID 在 SkillRegistry 中找不到 → 报错（同上）
  - `skill_tools_enabled` 为可选布尔字段，默认 `true`；设为 `false` 时聊天路径不暴露 Skill 工具链
- **API**：
  - `get(solution_id) -> Solution`：未找到（含 invalid）抛 `SolutionNotFound`
  - `list_all() -> list[Solution]`：仅返回有效 Solution
  - `list_invalid() -> dict[str, str]`：用于 `/api/solutions` 展示开发期错误（可选）

### 3.3 SolutionPromptRenderer

```python
# host/solutions/prompt_renderer.py
import jinja2

# 共享 Environment，BaseLoader 让 {% include %} / {% extends %} / {% from %} / {% import %} 全部抛 TemplateNotFound
_ENV = jinja2.Environment(
    loader=jinja2.BaseLoader(),
    autoescape=False,
    undefined=jinja2.StrictUndefined,
    keep_trailing_newline=True,
)

def compile_template(source: str, *, name: str) -> jinja2.Template:
    # name 用作错误信息中的"模板名"，便于定位
    template = _ENV.from_string(source)
    template.name = name
    return template

def render(template: jinja2.Template, ctx: SolutionRenderContext) -> str:
    return template.render(**ctx.as_mapping())
```

`SolutionRenderContext` 由 PromptBuilder 在每次构建时填充。**user 对象总是完整存在**（匿名时 email/name 为空字符串而非缺 key），避免 StrictUndefined 在运行期炸：

| 变量 | 类型 / 来源 | 匿名/缺失时的兜底 |
|---|---|---|
| `workspace_dir` | `str`，session.workspace_dir 绝对路径 | — |
| `current_date` | `str`，`datetime.now().date().isoformat()` | — |
| `user` | `dict{email, name}` | `{"email": "", "name": ""}` |
| `session` | `dict{id}` | — |
| `solution` | `dict{id, name, version}` | — |
| `mode` | `dict{id, name}` | — |

### 3.4 sync_solution_skills（单函数，无新类）

```python
# host/solutions/skill_sync.py
def sync_solution_skills(
    *,
    workspace_root: Path,
    solution: Solution,
    skill_registry: SkillRegistry,
) -> None:
    """把 Solution 私有 skills + imported_skills 拷到 <workspace>/.agent/skills/<skill_id>/"""
    target_root = workspace_root / ".agent" / "skills"
    target_root.mkdir(parents=True, exist_ok=True)

    seen: set[str] = set()
    private_dir = solution.source_dir / "skills"
    if private_dir.is_dir():
        for child in private_dir.iterdir():
            if not child.is_dir():
                continue
            _check_collision(child.name, seen, source="private")
            _copy_skill_dir(child, target_root / child.name)
            seen.add(child.name)

    for imported_id in solution.imported_skills:
        meta = skill_registry.resolve_skill(imported_id)
        if meta is None:
            raise SolutionLoadError(f"imported_skills: {imported_id} not in registry")
        leaf = _disk_name_for(imported_id)            # <skill_id> 的纯 leaf
        _check_collision(leaf, seen, source="imported")
        _copy_skill_dir(meta.source_dir, target_root / leaf)
        seen.add(leaf)
```

复用现有 `copy_skill_common` / `SkillMeta.source_dir` / `canonical_to_disk` 等原语。**注意 skill 目录是 `<workspace>/.agent/skills/`，不是 `.blade/skills/`**（参见现有 `_engine_primary_skill.py` 与 `_engine_helpers.sync_session_skills`）。

### 3.5 InitRunner（D-06）

```python
# host/solutions/init_runner.py
async def run(
    *,
    init_script: Path,            # solution.source_dir / "init" / "run.sh"
    workspace_dir: Path,
    solution_dir: Path,
    command_runner: CommandRunner,
    timeout_seconds: int = 120,
) -> None:
    if not init_script.is_file():
        return
    result = await command_runner.run(
        ["bash", str(init_script)],
        cwd=str(workspace_dir),
        env={"WORKSPACE_DIR": str(workspace_dir), "SOLUTION_DIR": str(solution_dir)},
        timeout=timeout_seconds,
    )
    if result.exit_code != 0:
        raise SolutionInitFailed(
            stdout_tail=result.stdout[-2000:],
            stderr_tail=result.stderr[-2000:],
            exit_code=result.exit_code,
        )
```

`SOLUTION_DIR` 直接指向源目录（D-13：本期不做镜像快照）。

### 3.6 LegacyResolver

```python
# host/solutions/legacy_resolver.py
LEGACY_TEMPLATE_TO_SOLUTION: dict[str, str] = {
    "default": "default",
    "skill_editor": "skill_editor",
}

@dataclass(frozen=True)
class ResolvedTopLevel:
    kind: Literal["solution", "template"]
    id: str

def resolve_for_db(*, solution_id: str | None, template_id: str | None) -> ResolvedTopLevel:
    if solution_id and template_id:
        raise CorruptedSessionError(...)
    if solution_id:
        return ResolvedTopLevel("solution", solution_id)
    if template_id:
        if template_id in LEGACY_TEMPLATE_TO_SOLUTION:
            return ResolvedTopLevel("solution", LEGACY_TEMPLATE_TO_SOLUTION[template_id])
        if template_id in TEMPLATES:           # 从注册表判断而非硬编码 {vibe_coding, ship_attack}
            return ResolvedTopLevel("template", template_id)
        logger.warning("unknown template_id=%s, falling back to default solution", template_id)
        return ResolvedTopLevel("solution", "default")
    return ResolvedTopLevel("solution", "default")

def resolve_for_create(*, solution_id: str | None, template_id: str | None) -> ResolvedTopLevel:
    """新建 session 时用：未知 ID 直接抛 ValueError，不 fallback default。"""
    if solution_id and template_id:
        raise ValueError("solution_id and template_id are mutually exclusive")
    if solution_id:
        if solution_id not in solution_registry:
            raise ValueError(f"unknown solution_id: {solution_id}")
        return ResolvedTopLevel("solution", solution_id)
    if template_id:
        if template_id in LEGACY_TEMPLATE_TO_SOLUTION:
            # 新建时写入新口径 solution_id，不再写 legacy template_id
            return ResolvedTopLevel("solution", LEGACY_TEMPLATE_TO_SOLUTION[template_id])
        if template_id in TEMPLATES:
            return ResolvedTopLevel("template", template_id)
        raise ValueError(f"unknown template_id: {template_id}")
    return ResolvedTopLevel("solution", "default")
```

### 3.7 SessionInfo / SessionIndex 改动（关键集成点）

```python
# host/sessions/_types.py 或 manager.py
@dataclass
class SessionInfo:
    ...
    solution_id: str | None = None
    template_id: str | None = None    # 改为 Optional；移除原"必填 default"语义
```

`host/sessions/index.py`：
- `_SELECT_COLUMNS`、`CREATE TABLE`、`create()`、`_row_to_info()`、`list/count` 过滤、`_session_to_dict()` 全部带 `solution_id`
- `create()` 写入前断言 `not (solution_id and template_id)`
- 新增 `_migrate_add_solution_id()`：检查列存在则跳过，否则 ALTER ADD
- 现有 `_migrate_entry_type_to_template_id()` 不动（只对历史 `entry_type` 行起作用，与 solution_id 无关）

### 3.8 ChatOrchestrator / PromptBuilder / 工具装配集成

**ChatOrchestrator._run_chat**（`host/orchestrator/chat.py`）：
- 移除 `template = TEMPLATES[TemplateId(str(session_info.template_id))]` 这种硬编码
- 改为：`resolved = LegacyResolver.resolve_for_db(session_info.solution_id, session_info.template_id)`
- 后续区分 `resolved.kind`：
  - `"template"` → 取 `TEMPLATES[resolved.id]`，沿用现有 `template.extra_tools` / `template.prompt`
  - `"solution"` → 取 `SolutionRegistry.get(resolved.id)`；`extra_tools` 视为空集合（首期 Solution 不引入 tool 白名单概念）；`template.prompt` 替换为 Jinja2 渲染结果

**PromptBuilder.build**（`host/orchestrator/prompt.py`）：
- 现行 `_join_parts(base_prompt, template.prompt, mode.prompt, skills_prompt, ...)` 链路保留
- 加一个参数 `top_level: ResolvedTopLevel`：
  - `"template"` → `template_or_solution_prompt = template.prompt`
  - `"solution"` → `template_or_solution_prompt = SolutionPromptRenderer.render(...)`
- **其余拼接组件（base_prompt / mode.prompt / skills_prompt / memory / cwd / date / compaction）全部不变**

**`_build_mode_tool_registry`**：当前会扫描 `TEMPLATES.values()` 排除 template-scoped tools；Solution 路径下这部分照旧（Solution 路径不引入额外 tool 概念，所以不参与该过滤）。**Solution 路径下不暴露 `SearchSkillsTool`**——通过在装配时跳过 SearchToolProvider 的 skill search tool 注册实现。

### 3.9 互斥校验（多层防御）

| 层 | 校验内容 |
|---|---|
| `server.routes.sessions.CreateSessionRequest` | pydantic `model_validator`：`solution_id ⊥ template_id`、`solution_id ⊥ primary_skill_id` |
| `Engine.create_session` | 同上，作为防御性 assertion，TUI 与内部调用直接到 Engine 时也能挡住 |
| `SessionIndex.create` | `assert not (solution_id and template_id)`，写库前最后一道闸 |
| `SessionIndex._row_to_info` | 读出来发现两者非空 → `raise CorruptedSessionError` |

### 3.10 数据库迁移

```python
# host/sessions/index.py
def _migrate_add_solution_id(conn: sqlite3.Connection) -> None:
    cols = {row[1] for row in conn.execute("PRAGMA table_info(sessions)")}
    if "solution_id" in cols:
        return
    conn.execute("ALTER TABLE sessions ADD COLUMN solution_id TEXT")
```

无回填、无双写。读取时由 LegacyResolver 处理。

## 4. 前端设计

### 4.1 路由

```typescript
// apps/web/src/App.tsx
<Route path="/" component={HomePage} />                               // 改造：加 Launcher 卡片区
<Route path="/sol/:solutionId/sess/:sessionId" component={SolutionShell} />  // 新增
<Route path="/chat/:sessionId" component={ChatRouteBridge} />         // 不动（vibe_coding / ship_attack 仍走这里）
```

### 4.2 HomePage 改造

**现状**：HomePage 是输入框 + sidebar + "app dev / vibe_coding 快捷创建"按钮。

**改造**：保留输入框入口（首屏体验不变），在输入框下方新增 Launcher 区块，分两组：
- **工作环境**（Solution 卡片）：`default`、`skill_editor`
- **经典模板**（SessionTemplate 卡片，弱视觉提示）：`vibe_coding`、`ship_attack`

数据源：
```typescript
const { data: solutions } = useQuery({ queryKey: ["solutions"], queryFn: fetchSolutions })
const { data: templates } = useQuery({ queryKey: ["templates"], queryFn: fetchTemplates })
```

点击行为：
```typescript
// Solution 卡片
const { sessionId } = await api.sessions.create({ solution_id: solution.id })
navigate(`/sol/${solution.id}/sess/${sessionId}`)

// SessionTemplate 卡片（沿用现有逻辑）
const { sessionId } = await api.sessions.create({ template_id: template.id })
navigate(`/chat/${sessionId}`)
```

### 4.3 SolutionShell + Layout 分发

```typescript
// apps/web/src/layouts/SolutionShell.tsx
const layoutMap: Record<LayoutType, ComponentType<{ sessionId: string }>> = {
  "default": DefaultLayout,
  "skill-editor": SkillEditorLayout,
}

function SolutionShell({ params: { solutionId, sessionId } }) {
  const { data: session } = useSession(sessionId)
  const layoutType = session?.solution?.layout_type
  const Layout = (layoutType && layoutMap[layoutType]) ?? DefaultLayout
  if (layoutType && !layoutMap[layoutType]) {
    reportError(`Unknown layout_type: ${layoutType}`)   // D-16：错误监控显眼上报
  }
  return <Layout sessionId={sessionId} />
}
```

**`DefaultLayout`**：直接复用现有 `ChatRouteBridge` → `AppShell` → `ChatView` 的结构（薄包装，只换路由参数来源）。

**`SkillEditorLayout`**：当前 SKILL_EDITOR template 的实际 UI 入口是通过 `ChatInput` 中检查 `template_id === "skill_editor"` 启用"添加上下文"等能力。本期实现：
- 复用 `ChatView / CenterPanel / RightPanel / ChatInput` 整套组件
- 把 `ChatInput` 内的 `template_id === "skill_editor"` 判断改为 `session.solution_id === "skill_editor" || session.template_id === "skill_editor"`（兼容 legacy 历史 session）
- 不抽 SkillEditorLayout 私有的视觉样式，仅作为路由壳子

> 即 SkillEditorLayout 与 DefaultLayout 内容差异极小，主要差在 ChatInput 的能力开关上。如此可避免大规模 UI 拷贝。

### 4.4 schemas / 类型

```typescript
// web/packages/core/src/types/solution.ts
export type LayoutType = "default" | "skill-editor"
export interface Solution {
  id: string
  name: string
  version: string
  description?: string
  layout_type: LayoutType
}

// web/packages/core/src/api/sessions.ts
export interface SessionInfo {
  ...
  solution_id?: string | null
  template_id?: string | null
  solution?: Solution                 // 后端 GET /api/sessions/:id 时附带
}

export interface CreateSessionRequest {
  intent?: string
  solution_id?: string
  template_id?: string
  primary_skill_id?: string
}
```

### 4.5 流式 / 历史一致性

后端 `SocketBridge` / `ProjectionBuilder` 写出 turn 事件时，payload 应同时包含 `solution_id` 与 `template_id`（其中之一为空）。前端 `ChatRouteBridge` / `SolutionShell` 都从 SessionInfo 读取，不依赖事件 payload 中的 ID。

## 5. 测试策略

### 5.1 后端

- `tests/host/test_solution_registry.py`：扫描内置目录、manifest 校验、`AGENTS.md.j2` 可选、`{% include %}` `{% extends %}` `{% from %}` `{% import %}` 全部抛错、缺 manifest、`system_prompt:` 字符串字段被拒绝；单个 Solution 编译失败不阻断启动且 list_all 不返回
- `tests/host/test_solution_prompt_renderer.py`：变量注入、StrictUndefined 行为、`user.email/name` 为空时不炸、模板异常带模板名
- `tests/host/test_skill_sync.py`：私有 skill + imported_skills 拷贝；私有与 imported 同名报错；imported 不在 registry 报错
- `tests/host/test_init_runner.py`：成功 / 退出码非零抛异常 / 超时 / `WORKSPACE_DIR` `SOLUTION_DIR` 注入正确 / cwd 正确 / 没有脚本时跳过
- `tests/host/test_legacy_resolver.py`：6 种 DB 状态全覆盖（solution-only / template-only legacy / template-only kept / template-only unknown / 两空 / 两非空）；`resolve_for_create` 拒绝未知与 fallback
- `tests/host/test_session_index_migration.py`：ALTER 幂等；CREATE TABLE 字段；create 写入互斥校验
- `tests/host/test_chat_orchestrator_solution.py`：Solution 路径不取 TEMPLATES；`extra_tools` 空集合
- `tests/host/test_prompt_builder_solution.py`：Solution 路径下 base_prompt / mode.prompt / skills_prompt / memory / cwd / date 仍正确拼接
- `tests/server/test_create_session_route.py`：互斥校验、`primary_skill_id + solution_id` 互斥、未知 solution_id 4xx、不传任何 ID 创建普通 chat（`solution_id=NULL`）
- `tests/server/test_resume_session_route.py`：四种持久化状态都能恢复；`template_id=default` 历史 session 不触发 KeyError
- `tests/server/test_init_failure_cleanup.py`：init/run.sh 失败后 session row / workspace 是否清理（行为以现有清理逻辑为准，测试只断言）
- `tests/server/test_solutions_route.py`：`GET /api/solutions` 返回有效 Solution 列表
- `tests/server/test_session_event_payload.py`：流式 turn 事件 payload 含 `solution_id`；REST 历史一致

### 5.2 前端

- 类型检查 + Biome lint + 现有测试套件不退化
- 浏览器手测：HomePage 默认输入框 → 创建普通 chat → 发消息正常；点 skill_editor Solution → SkillEditorLayout 的 ChatInput 启用"添加上下文"
- `unknown layout_type` fallback：构造 mock，校验 `reportError` 被调用并仍渲染 DefaultLayout
- 录 GIF：HomePage → Solution Launcher → 进入 default → 发消息成功

## 6. 文件清单（高层）

**新增（后端）**：
- `host/src/blade_agent/host/solutions/{__init__,model,manifest,prompt_renderer,skill_sync,init_runner,legacy_resolver,registry}.py`
- `host/src/blade_agent/host/solutions/builtin/skill_editor/{solution.yaml,AGENTS.md.j2}`
- `server/src/blade_agent/server/routes/solutions.py`
- 对应测试文件（见 §5.1）

**修改（后端）**：
- `host/src/blade_agent/host/sessions/index.py`：迁移 + solution_id 列读写 + 互斥写入校验
- `host/src/blade_agent/host/sessions/manager.py`：create / load 分支；调 sync_solution_skills + InitRunner
- `host/src/blade_agent/host/sessions/_types.py`：SessionInfo 加 solution_id；template_id 改 Optional
- `host/src/blade_agent/host/sessions/templates/_registry.py`：移除 DEFAULT、SKILL_EDITOR
- `host/src/blade_agent/host/orchestrator/prompt.py`：加 Solution 分支（仅替换 template.prompt 部分）
- `host/src/blade_agent/host/orchestrator/chat.py`：ResolvedTopLevel 替换硬编码 TEMPLATES[...]
- `host/src/blade_agent/host/engine.py`：装配 SolutionRegistry；create_session 防御校验；分发
- `host/src/blade_agent/host/projections/builder.py`（如适用）：turn 事件 payload 加 solution_id
- `server/src/blade_agent/server/routes/sessions.py`：CreateSessionRequest 字段 + 互斥校验 + GET 返回 solution 信息
- `server/src/blade_agent/server/socket_bridge.py`（如适用）：事件 payload 同步

**新增（前端）**：
- `web/apps/web/src/layouts/{SolutionShell,DefaultLayout,SkillEditorLayout}.tsx`
- `web/packages/core/src/types/solution.ts`
- `web/packages/core/src/api/solutions.ts`：fetchSolutions / fetchSolutionList

**修改（前端）**：
- `web/apps/web/src/App.tsx`：新路由
- `web/apps/web/src/pages/HomePage.tsx`：Launcher 区块
- `web/packages/core/src/api/{sessions,schemas}.ts`：solution_id 字段
- `web/apps/web/src/components/chat/ChatInput.tsx`（或对应判断处）：`solution_id === "skill_editor" || template_id === "skill_editor"`

**修改（文档）**：
- 项目根 `CLAUDE.md`：在"关键约定"块中加入"`SessionTemplate` 已废弃，仅保留 `vibe_coding` / `ship_attack`；禁止再新增 `SessionTemplate`，新顶层包必须以 Solution 形态实现"
- 项目根 `AGENTS.md`：同上
- `docs/specs/260506-solution-architecture/{requirements,design,tasks,review}.md`：本期产出

## 7. 风险与权衡

| 风险 | 缓解 |
|---|---|
| Solution 与 SessionTemplate 双路径分叉，后续维护负担 | CLAUDE.md / AGENTS.md 明确禁止扩展 SessionTemplate；下一版评估全量迁移 |
| 内置 Solution Jinja2 模板编译失败导致服务启动崩 | 单个 Solution 失败仅记录，不影响普通 chat 与其他入口可用 |
| LegacyResolver 白名单未来漂移 | `resolve_for_db` 从注册表（TEMPLATES）判断有效模板，不硬编码列表 |
| 新建路径误传未知 ID 被 fallback 到 default | `resolve_for_create` 与 `resolve_for_db` 分开，新建场景未知 ID 直接 4xx |
| `init/run.sh` 不限网，可能出意外 | 当前 Solution 全部内置且开发者可信；下一版引入沙盒前先靠 review 把关 |
| Jinja2 StrictUndefined 在匿名用户场景炸 | `user` 对象始终注入完整结构（`{email: "", name: ""}`），不缺 key |
| 互斥约束被内部调用绕过 | server / Engine / SessionManager / SessionIndex 四层防御 |
| 前端 Launcher 同时展示两类卡片让用户混淆 | 视觉分组 + legacy 弱化提示；后续 vibe_coding / ship_attack 完成 Solution 化后此组消失 |

## 8. 不在本期实施

- `BLADE_SOLUTION_PATHS` 外部源目录注入
- Solution Registry 远程下载 / 签名 / `.blade_sol.zip` 打包
- vibe_coding / ship_attack 的 Solution 化迁移
- `allow_skill_search` 字段
- Solution 整目录镜像快照到 `.blade/solution/`
- 多 Solution 切换 UI
- Skill `scope` 字段、私有命名空间
- Solution 级 `extra_tools` 白名单
