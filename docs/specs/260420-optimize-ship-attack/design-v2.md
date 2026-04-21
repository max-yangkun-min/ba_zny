# 技术设计 v2

## 0. 背景

当前 `ship-attack` 页面对 session 的建模有一个根本问题：

- `GET /api/sessions/{session_id}/skills` 返回的是 **session 目录下全部可用 skill**
- 前端却把这个接口当成 **主 skill 查询接口**
- 因此只要一个 session 里存在多个 skill，页面就失去唯一配置源，只能拒绝进入

这使得两个本应独立的概念被混在了一起：

1. **这个 session 的主 skill 是谁**
2. **这个 session 当前有哪些 skill 可用**

v2 设计的目标是把这两个概念彻底拆开：

- session 可以存在多个可用 skill
- `ship-attack` 页面只消费 session 绑定的 **主 skill**
- 主 skill 的界面配置在 **创建 session 时固化**

## 1. 核心原则

- `ship-attack` 页面不再依赖 `/api/sessions/{id}/skills` 的返回长度做门控
- 每个 session 可以有多个可用 skill，但只能有一个 `primary_skill_id`
- 阶段、步骤、标题、并行模式等页面骨架只来自 `primary_skill`
- session 创建后，`primary_skill_id` 不因后续安装/重同步其他 skill 而漂移
- 为避免 skill 配置后续变更影响历史会话，页面骨架优先使用 **创建时快照**

## 2. 数据模型

### 2.1 Skill 配置来源

每个 skill 继续使用自身 `SKILL.md` frontmatter 作为配置源，至少包括：

- `name`
- `description`
- `stages`
- `parallel_modes`

这部分不变。v2 改的是 **session 如何引用 skill 配置**，而不是 skill 配置本身的格式。

### 2.2 Session 主 Skill 绑定

给 `SessionInfo` 增加新字段：

```python
@dataclass(frozen=True, slots=True)
class SessionInfo:
    id: str
    intent: str
    status: SessionStatus
    created_at: datetime
    updated_at: datetime
    plan_summary: str | None = None
    user_id: str | None = None
    template_id: str = TemplateId.DEFAULT
    shared: bool = False
    legacy: bool = False
    primary_skill_id: str | None = None
```

语义：

- `primary_skill_id = None`：普通 session，未绑定 `ship-attack` 主 skill
- `primary_skill_id = "航母编队多轴反舰饱和打击"`：该 session 的页面骨架和重跑链路都以此 skill 为准

### 2.3 主 Skill 配置快照

新增会话级快照文件：

- 路径：`session_root/.blade/primary-skill.json`

结构建议：

```json
{
  "version": 1,
  "skill_id": "航母编队多轴反舰饱和打击",
  "title": "航母编队多轴反舰饱和打击",
  "description": "...",
  "stages": [
    {
      "id": "planning",
      "name": "前置规划",
      "steps": [
        { "n": 1, "label": "态势分析" }
      ]
    }
  ],
  "parallel_modes": [
    {
      "id": "attack",
      "name": "攻击优先",
      "prompt_hint": "..."
    }
  ],
  "captured_at": "2026-04-21T10:00:00Z"
}
```

选择快照而不是每次实时读 skill 的原因：

- 避免 SKILL.md 更新后，旧 session 的阶段条、步骤标题、并行模式发生漂移
- 保证历史会话的 UI 结构稳定
- 让 `ship-attack` 的 what-if 重跑始终基于会话创建时的流程定义

## 3. 创建与绑定流程

### 3.1 创建 Session

`POST /api/sessions` 请求体增加可选字段：

```json
{
  "intent": "xxx",
  "template_id": "default",
  "primary_skill_id": "航母编队多轴反舰饱和打击"
}
```

规则：

- 普通创建：不传 `primary_skill_id`
- 从 skill 页或 `ship-attack` 专用入口创建：必须传 `primary_skill_id`

后端创建流程：

1. 创建 session 记录，写入 `primary_skill_id`
2. 初始化 workspace / history
3. 将主 skill resolve 到 session 技能目录，确保可执行
4. 从 skill registry 读取当前 skill 配置
5. 生成 `primary-skill.json` 快照

### 3.2 绑定后稳定性

一旦 session 创建完成：

- `primary_skill_id` 固定，不因 `list_session_skills()` 结果变化而重算
- 即使用户后续又往 session 里安装了 2 个辅助 skill，`ship-attack` 仍只读主 skill 快照
- 其他 skill 只影响“可调用能力”，不影响页面骨架

### 3.3 关系图

```mermaid
flowchart TD
  A[创建 session] --> B[写入 SessionInfo.primary_skill_id]
  B --> C[同步主 skill 到 session workspace]
  C --> D[生成 .blade/primary-skill.json]
  D --> E[ship-attack 页面读取 session detail]
  E --> F[用主 skill 快照渲染阶段/步骤/标题/并行模式]
  G[/api/sessions/:id/skills] --> H[仅表示 session 当前可用 skill 列表]
```

## 4. 后端改动

### 4.1 SessionIndex 扩展

`host/src/blade_agent/host/sessions/index.py`

- `sessions` 表新增 `primary_skill_id TEXT`
- `SessionInfo` 增加 `primary_skill_id`
- `create()` / `get()` / `list()` / `_session_to_dict()` 全链路透传

说明：

- `primary_skill_id` 适合放在 SQLite 索引里，便于列表页、筛选、诊断
- `primary_skill_snapshot` 不放表列，避免把大段嵌套 JSON 混入 sessions 列表查询

### 4.2 SessionManager 新增主 Skill 快照读写

新增辅助方法：

- `write_primary_skill_snapshot(session_id, snapshot)`
- `read_primary_skill_snapshot(session_id) -> dict | None`

建议位置：

- `host/src/blade_agent/host/sessions/manager.py`
- 或新增 `host/src/blade_agent/host/sessions/primary_skill.py`

### 4.3 create_session 接口扩展

`server/routes/sessions.py`

- `CreateSessionBody` 增加 `primary_skill_id: str | None = None`
- `engine.create_session()` 增加同名参数

`engine.create_session()` 中新增逻辑：

- 若传了 `primary_skill_id`，则 resolve skill
- 若 skill 不存在，直接返回 422
- 若存在，写 `primary_skill_id` 并生成快照

### 4.4 Session Detail API 扩展

`GET /api/sessions/{session_id}` 返回增加：

```json
{
  "primary_skill_id": "航母编队多轴反舰饱和打击",
  "primary_skill_snapshot": {
    "title": "...",
    "stages": [...],
    "parallel_modes": [...]
  }
}
```

这里的 `primary_skill_snapshot` 是 `ship-attack` 页面真正依赖的数据源。

### 4.5 `/api/sessions/{id}/skills` 语义保持不变

该接口继续表示：

- session 当前可用的全部 skill 列表

不再承担：

- 主 skill 判定
- 页面骨架查询

### 4.6 重同步行为

`POST /api/sessions/{id}/skills:resync` 的新约束：

- 不得修改 `primary_skill_id`
- 若重同步后主 skill 在 workspace 中缺失，返回告警信息并要求补救
- 不自动把其他 skill 提升为主 skill

## 5. 前端改动

### 5.1 ship-attack 读取路径调整

新增 hook，例如：

- `useSessionPrimarySkillMeta()`

读取顺序：

1. `GET /api/sessions/{id}`
2. 取 `primary_skill_id`
3. 取 `primary_skill_snapshot`

判定规则改为：

- `primary_skill_id` 为空：显示“该会话未绑定作战流程 skill”
- `primary_skill_snapshot` 缺失：显示“该会话的 skill 配置未初始化完成”
- 不再因为 `listSessionSkills().length > 1` 拒绝进入

### 5.2 页面骨架的数据源

以下模块统一改读 `primary_skill_snapshot`：

- 页面标题
- `StageStepBar`
- `useStepManifestView()` 的 canonical step manifest
- `ParallelLaunchButton`
- what-if 的 step 边界判断

可选补充：

- 若需要展示 skill 的长描述、作者等非骨架信息，可以再用 `primary_skill_id` 请求 `/api/skills/{skill_id}`
- 但骨架类字段以 snapshot 为准

### 5.3 新建 Session 的入口调整

从 skill 卡片或 `ship-attack` 专用入口创建 session 时：

- 前端必须把 `primary_skill_id` 一并传给 `createSession`

这意味着“打开某个 skill 的页面”与“创建一个普通空 session”要区分开。

### 5.4 多 Skill Session 的页面行为

新模型下，多 skill session 是允许的：

- 主 skill：决定 `ship-attack` 页面的结构
- 其他 skill：仅作为 session 内可用能力存在

因此用户看到的行为将变成：

- 这个 session 可以装 3 个 skill
- 但阶段条、步骤卡、what-if 只属于那个主 skill

## 6. What-if 链路的语义修正

v2 下，what-if 的“step N 到末尾”必须明确为：

- `primary_skill_snapshot.stages` 展开的 canonical step 链

而不是：

- session 目录里所有 skill 混合后的步骤全集

这样可以保证：

- `from_step`
- `last_step`
- `rerunningSteps`
- `deprecate_entry_ids`

都落在同一条主 skill 流程线上。

## 7. 迁移策略

### 7.1 新 Session

新创建的 session 直接采用新模型：

- 有 `primary_skill_id`
- 有 `primary_skill_snapshot`

### 7.2 老 Session

对存量 session 采用保守迁移：

- 若 `primary_skill_id` 为空且 `/api/sessions/{id}/skills` 恰好返回 1 条
  - 允许一次性自动回填 `primary_skill_id + snapshot`
- 若 `primary_skill_id` 为空且 skill 数量为 0 或 > 1
  - 不自动猜测
  - 保持“未绑定主 skill”状态

这样可以避免把历史多 skill session 错绑到第一条 skill 上。

## 8. 测试策略

### 8.1 后端

- `SessionIndex` 新字段迁移测试
- `create_session(primary_skill_id=...)` 成功写入测试
- `create_session(primary_skill_id=不存在)` 返回 422
- `GET /api/sessions/{id}` 返回快照测试
- 老 session 自动回填测试

### 8.2 前端

- `useSessionPrimarySkillMeta()`：
  - 有主 skill
  - 无主 skill
  - 多 skill 但有主 skill
- `StageStepBar` / `ParallelLaunchButton` 改读 snapshot 的回归测试
- `ship-attack` 不再因为 `session-skills.length > 1` 被拦截

### 8.3 手工验证

- 创建一个绑定主 skill 的新 session，确认页面骨架正常
- 再向该 session 安装 2 个辅助 skill，确认页面不再报“3 个 skill”
- 触发 what-if，确认仍按主 skill 的步骤链重跑

## 9. 风险与取舍

- 引入 `primary_skill_snapshot` 后，session detail 结构会更重，但换来历史稳定性
- 如果未来支持“切换主 skill”，需要明确这是否意味着：
  - 只改后续 UI 展示
  - 还是开启一条新的流程历史

本期不支持“切换主 skill”。一个 session 的主 skill 在创建后固定不变。

## 10. 结论

v2 的核心改动不是“允许多 skill”，而是：

- **允许 session 有多个可用 skill**
- **要求 session 只有一个显式主 skill**
- **ship-attack 页面只消费这个主 skill 的快照**

这样既能保留 session 的扩展能力，也能保证 `ship-attack` 这类强结构化页面有唯一、稳定、可追溯的配置来源。
