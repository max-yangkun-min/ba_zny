---
name: 合作伙伴 Skill 直注入协议 - 技术设计
date: 2026-04-18
---

# 技术设计

## 架构概览

```
┌──────────────────────────────────────────────────────────────┐
│  外部 Host 页面（场景A：blade-agent 作为 iframe 被嵌入）      │
│  │  postMessage{installSkill}  ───┐                           │
│  ┌───────────────────────────────▼────────────────────────┐  │
│  │  <iframe src="blade-agent">                             │  │
│  │   blade-agent web                                       │  │
│  │    └─ parent-bridge.ts  attachHostBridgeListener       │  │
│  │         window.addEventListener("message")  ◄──────┐    │  │
│  │         • envelope.__bladeBridge 识别              │    │  │
│  │         • switch(action):                          │    │  │
│  │             installSkill → HTTP POST 写盘           │    │  │
│  │             HOST_BRIDGE_ACTIONS → dispatch         │    │  │
│  │                                                    │    │  │
│  │    ┌───────────────────────────────────────────┐  │    │  │
│  │    │ <iframe _meta.ui resource>  (场景B)        │  │    │  │
│  │    │  第三方工具 UI 卡片                         │  │    │  │
│  │    │  postMessage{installSkill} ────────────────┘    │  │
│  │    └───────────────────────────────────────────┘       │  │
│  └────────────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────┘
                                                                
说明：同一个 window 的 message 事件天然同时接收来自 parent window 
和 child iframe 的 postMessage，parent-bridge.ts 不对 event.source 
做校验，场景 A/B 共用同一 listener 同一 envelope 解析。
                           │ 收到 installSkill
                           ▼  HTTP POST
┌──────────────────────────────────────────────────────────────┐
│  Server: POST /api/sessions/{sid}/skills/install              │
│    ↓                                                           │
│  Host: skills.installer.install_partner_skill()                │
│    • 校验 name / paths                                         │
│    • 写 staging 目录 + 原子替换（幂等）                         │
│    • emit("loop:tool_bridge", kind=installSkill)               │
│    ↓                                                           │
│  JsonlHistoryStore 追加 tool_bridge entry                      │
│  ProjectionBuilder 生成 tool_bridge ContentBlock               │
└──────────────────────────────────────────────────────────────┘
```

## 技术栈与选型

| 层 | 选型 | 备注 |
|---|---|---|
| 后端 API | FastAPI Pydantic models | 复用现有 `routes/sessions.py` 风格 |
| 校验 | 纯 Python 正则 + `Path.resolve()` | 与 `download_skill` 相同的 path traversal 策略 |
| 事件 | `emit("loop:tool_bridge", ...)` | 复用现有 infra（`chat.py:_emit_and_persist_tool_bridge`） |
| 前端 | 复用现有 `parent-bridge.ts` listener | 浏览器 `message` 事件天然收所有 postMessage 源，无需新 listener |
| HTTP | fetch via 现有 api client | 不走 socket.io |

## 后端设计

### 新文件 `host/src/blade_agent/host/skills/installer.py`

```python
# 伪代码骨架（Codex 自行完善）

_NAME_RE = re.compile(r"^[a-z0-9-]+____[a-z0-9-]+$")

class PartnerSkillFile(BaseModel):
    path: str        # 相对路径，禁止 ..、绝对路径
    content: str     # 文本内容（UTF-8）

class PartnerSkillInstallRequest(BaseModel):
    name: str
    files: list[PartnerSkillFile]

class PartnerSkillInstallResult(BaseModel):
    name: str
    skill_dir: str       # .agent/skills/{name} 绝对路径
    file_count: int
    overwritten: bool    # True 如果同名目录存在被覆盖

def install_partner_skill(
    session_workspace: Path,
    req: PartnerSkillInstallRequest,
) -> PartnerSkillInstallResult:
    """原子替换：先写 staging 目录，成功后再一次性 rename 替换 target。
    中途任何失败都清理 staging、保留既有 skill。"""
    _validate_name(req.name)
    _validate_files(req.files)   # 至少含 SKILL.md；无 ..；无绝对路径；无符号链接
    skills_root = session_workspace / ".agent" / "skills"
    target  = (skills_root / req.name).resolve()
    staging = skills_root / f".{req.name}.incoming.{os.getpid()}"  # 同盘兄弟目录
    staging.mkdir(parents=True)
    try:
        for f in req.files:
            dest = (staging / f.path).resolve()
            if not _is_within(dest, staging):
                raise PartnerSkillValidationError(...)
            if dest.exists() or dest.is_symlink():
                # 路径冲突（例如既有 `a` 又有 `a/b.txt`）显式拒绝
                raise PartnerSkillValidationError(...)
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text(f.content, encoding="utf-8")
        existed = target.exists()
        if existed:
            _remove_existing_target(target)
        os.rename(staging, target)   # 同盘 rename 在 POSIX 是原子的
    except BaseException:
        _remove_existing_target(staging)
        raise
    return PartnerSkillInstallResult(
        name=req.name, skill_dir=str(target),
        file_count=len(req.files), overwritten=existed,
    )
```

校验要点：
- `name` 正则匹配 `^[a-z0-9-]+____[a-z0-9-]+$`
- `files` 非空且至少一个 `path == "SKILL.md"`
- 每个 `path`：
  - 非绝对路径
  - 不含 `..` 段
  - Path 组件纯 ASCII/UTF-8 普通字符
  - 写入前 resolve 后必须在 `target` 目录内（防符号链接逃逸）

### 新文件 `server/src/blade_agent/server/routes/skill_install.py`（或复用 skills.py）

```python
@router.post("/{session_id}/skills/install")
async def install_skill(
    session_id: str,
    body: PartnerSkillInstallRequest,
    user = Depends(get_current_user_id),
    engine = Depends(get_engine),
) -> PartnerSkillInstallResult:
    session = engine.sessions.get_or_raise(session_id, user_id=user)
    try:
        result = install_partner_skill(session.workspace, body)
    except PartnerSkillValidationError as e:
        raise HTTPException(422, str(e))
    # emit bridge event，写入历史 + 推到前端 projection
    engine.chat.emit_partner_skill_installed(
        session_id=session_id, name=result.name, file_count=result.file_count,
    )
    return result
```

### ChatOrchestrator 扩展

在 `host/.../orchestrator/chat.py` 新增一个公共方法 `emit_partner_skill_installed(session_id, name, file_count)`：
- 复用 `_emit_and_persist_tool_bridge` 的写法（tool_call_id 为空字符串，表示非 tool 触发）
- bridge payload: `{"action": "installSkill", "payload": {"name": name, "file_count": file_count}}`
- 这样前端投影自然生成一条 `tool_bridge` block，用户在时间线上看到"此处安装了技能 X"

### SessionIndex 关联

Engine 需要一个方法从 session_id 拿到 workspace 路径。已存在 `engine.sessions.get_session_dir(session_id)` / `SessionInfo.workspace`（Codex 按实际 API 查）。

## 前端设计

### 改动 `web/packages/core/src/lib/parent-bridge.ts`

**设计要点**：场景 A（外部 host→我们 iframe）与场景 B（我们作为父页←子 iframe）是**同一条浏览器 message 事件链路**。现有 `attachHostBridgeListener` 已经对 `event.source` 零校验，只认 envelope 签名 `__bladeBridge:true`，所以两种拓扑天然复用。只需在 listener 里**新增一个 action 分支**。

改动如下：
1. `HOST_BRIDGE_ACTIONS` **不**加 `installSkill`（那是 `resourceBridgeDispatch` 的白名单，走 store 派发；installSkill 走 HTTP，语义不同）。
2. listener 在 envelope 识别通过后先 `switch(action)`：
   - `installSkill` → **信任边界加严**（见下）→ 解析 payload（arktype 校验 name / files）→ 调 `installPartnerSkill(sessionId, payload)` HTTP 封装
   - 命中 `HOST_BRIDGE_ACTIONS` → 原逻辑 `resourceBridgeDispatch(...)`
   - 其他 → 忽略
3. `event.source` 保持不校验（与现有行为一致），无需"放宽"。
4. **`installSkill` 专用信任边界**（回应 PR review，installSkill 会写入可执行代码、权限高于其他入站动作）：
   - 必须是规范 `__bladeBridge` 信封；**拒绝 legacy `__resourceBridge`**
   - 必须显式带 `direction: "host-to-agent"`
   - 两条都命中才继续，否则 `console.warn` 后直接 return
   - 其他入站动作（addContext / appendInput / sendMessage）维持原白名单语义不变

### 新文件 `web/packages/core/src/api/partner-skill.ts`

```ts
export async function installPartnerSkill(
  sessionId: string,
  payload: { name: string; files: Array<{ path: string; content: string }> },
): Promise<{ name: string; file_count: number; overwritten: boolean }> {
  const res = await apiFetch(`/api/sessions/${sessionId}/skills/install`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`installSkill failed: ${res.status}`)
  return res.json()
}
```

### Schema 定义

`web/packages/core/src/schemas/` 新增 arktype schema 校验 payload 结构（name 正则、files 非空、SKILL.md 存在）。前端先做一轮校验，失败直接 console.warn 丢弃，不打扰用户。

## 文件清单

| 文件 | 状态 | 说明 |
|---|---|---|
| `host/src/blade_agent/host/skills/installer.py` | 新建 | 核心写盘 + 校验逻辑 |
| `host/src/blade_agent/host/orchestrator/chat.py` | 改动 | 新增 `emit_partner_skill_installed` 方法 |
| `server/src/blade_agent/server/routes/skills.py` | 改动 | 新增 `POST /api/sessions/{sid}/skills/install`（优先放这里；如耦合度高再拆新文件） |
| `web/packages/core/src/lib/parent-bridge.ts` | 改动 | listener 加 installSkill 分支（复用现有 message listener，不新建文件） |
| `web/packages/core/src/api/partner-skill.ts` | 新建 | HTTP 调用封装 |
| `web/packages/core/src/schemas/partner-skill.ts` | 新建 | arktype 校验 schema |
| `docs/embed-bridge-protocol.md` | 改动 | 增加 installSkill 章节 |
| `host/src/blade_agent/host/sessions/templates/_skill_editor_guide/docs/partner-skill-install.md` | 新建 | 详细协议说明（D-10a） |
| `host/src/blade_agent/host/sessions/templates/_skill_editor_guide/SKILL.md` | 改动 | 末尾加一句指引（D-10b） |
| `tests/test_partner_skill_install.py` | 新建 | 覆盖 installer 校验 + 写盘 + 幂等 |

## 测试策略

1. **单元测试** `test_partner_skill_install.py`：
   - name 不匹配 `____` → 抛校验异常
   - files 缺 SKILL.md → 抛
   - path 含 `..` / 绝对路径 → 抛
   - 正常写盘后目录结构正确
   - 同名覆盖：旧文件被删除，新 files 正确写入
   - 覆盖时 `overwritten=True`
2. **API 集成**：扩展 `test_server_e2e.py` 或新增 case，调 POST 验证 422 / 200 行为。
3. **前端**：无需新增测试（listener 逻辑在手动验证下即可），但在 PR 描述中附手动验证步骤。
4. **生效验证**：集成测试中安装后立即调 `get_session_skills(session_dir)` 确认新 skill 出现。

## 安全考虑

- 合作伙伴受信，不做 origin 白名单（D-09）
- path traversal 用 `Path.resolve()` + 前缀检查兜底
- `name` 正则 `^[a-z0-9-]+____[a-z0-9-]+$` 限制目录名空间
- **原子写入**：installer 先写同盘 staging 目录、全部成功后再 `os.rename`；任何失败都不破坏既有 skill。路径冲突（例如同请求内 `a` 与 `a/b.txt`）显式拒绝
- **installSkill 信封加严**：前端只接受规范 `__bladeBridge` + 显式 `direction: "host-to-agent"`，legacy `__resourceBridge` 和缺字段的信封全部拒绝。比其他入站动作严格一档，防止内嵌 `_meta.ui` iframe 被用来伪造安装

## 关联关键决策回顾

- D-01 ~ D-10b：全部落实到上述文件
- 无新增持久存储（skill 就是目录）
- 无新增 socket.io 事件类型（复用 loop:tool_bridge）
