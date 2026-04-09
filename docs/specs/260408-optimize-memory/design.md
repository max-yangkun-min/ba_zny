# 技术设计：记忆系统优化

## 简介

本设计以 **PR #298 的记忆机制** 作为产品与实现基线，而不是以当前 `main` 中已经漂移后的实现细节为基线。

目标不是直接在现有 `MemoryStore` 上“平铺式加功能”，而是分两步推进：

1. **Phase 0：在当前代码结构中恢复 PR #298 的核心能力**
   - 通用记忆在对话开始时注入
   - 技能记忆在技能上下文中优先注入
   - 多技能场景避免错误提取
   - fork / 子 agent 能继承记忆上下文
2. **Phase 1：在恢复后的链路上增量实现新需求**
   - 技能优先召回排序
   - 记忆淘汰与预算控制
   - 写入去重与合并
   - 用户可见可控
   - 记忆使用可解释性

这样做的原因是：需求文档希望基于已有记忆能力继续演进，而不是重写一套新机制。如果不先恢复 PR #298 的关键注入链路，后续很多 P0/P1 能力会缺少可靠挂点。

## 架构概览

### 总体分层

```mermaid
flowchart TD
    A[ChatOrchestrator / Engine] --> B[Memory Injection Coordinator]
    B --> C[MemoryStore]
    A --> D[Post-chat Extraction Pipeline]
    D --> C
    E[SkillToolProvider / Fork Path] --> B
    F[REST API /api/memories] --> C
    G[Web Memories Page] --> F
    H[Projection + Socket Events] --> G
```

### 设计原则

1. **先恢复，再扩展**：先恢复 PR #298 的行为闭环，再叠加新需求。
2. **召回与去重分离**：召回查询服务于“注入最有价值的记忆”，去重查询服务于“找到可能重复的候选”，两者不能复用同一个接口。
3. **SQL 优先**：技能优先、disabled 过滤、分页、排序都尽量在 SQL 层完成，避免全量加载后内存筛选。
4. **边界优先**：所有读写、治理、去重、API 操作都要明确 `user_id` 和 `skill_name` 的边界。
5. **流式/历史一致**：新增记忆事件必须能同时支撑 WebSocket 流式渲染和 REST 历史回放。

## 一、Phase 0：恢复 PR #298 基线能力（P0 前置）

### 1.1 恢复目标

在当前仓库结构中，恢复 PR #298 的以下行为语义：

1. 对话开始时注入**通用记忆**
2. 当对话进入明确技能上下文时，优先注入**该技能记忆**
3. 技能记忆与通用记忆可以共同注入，但技能记忆必须排在前面
4. 多技能轮次仍避免写入错误的技能级记忆
5. fork / 子 agent / 技能读取路径可以获得与主对话一致的记忆能力

### 1.2 当前代码中的落点

虽然仓库结构已经从 PR #298 时的路径演进，但恢复点仍然清晰：

| 目标能力 | 当前代码落点 |
|------|------|
| 对话开始注入通用记忆 | `host/src/blade_agent/host/orchestrator/chat.py` |
| 技能上下文注入技能记忆 | `host/src/blade_agent/host/tool_host/skill.py` |
| 子 agent 继承记忆上下文 | fork / child registry 创建路径 |
| 对话结束后提取记忆 | `host/src/blade_agent/host/engine.py` |
| 记忆存储与查询 | `host/src/blade_agent/host/memory/store.py` |

### 1.3 注入协调器

新增一个轻量协调层，建议命名为 `MemoryInjectionCoordinator`，职责如下：

1. 根据当前上下文判断注入模式：
   - `general_only`
   - `skill_and_general`
2. 调用 `MemoryStore` 获取两个独立集合：
   - 技能记忆
   - 通用记忆
3. 按固定规则构造注入文本：
   - 技能记忆在前
   - 通用记忆在后
   - 总数不超过注入上限
4. 返回结构化结果：

```python
class InjectionResult(TypedDict):
    injected: list[dict[str, Any]]
    skill_memories: list[dict[str, Any]]
    general_memories: list[dict[str, Any]]
    text: str
```

> 不直接在 `ChatOrchestrator` 或 `SkillToolProvider` 内部拼接 SQL 和文本，避免后续 P0/P1 能力散落到多个调用点。

### 1.4 注入规则

#### 对话入口

- 若当前未识别出唯一技能，注入通用记忆
- 若当前已识别出唯一技能，注入“该技能记忆 + 通用记忆”

#### 技能读取路径

- `GetSkillContent(skill_id=...)` 成功命中技能时，附带该技能相关的记忆块
- 若同时存在通用记忆，则技能记忆在前，通用记忆在后

#### fork / 子 agent

- 子 agent 如果绑定 `skill_id`，则注入该技能记忆 + 通用记忆
- 子 agent 如果未绑定 `skill_id`，则注入通用记忆

### 1.5 技能识别策略

`detect_skill_from_messages()` 保留 PR #298 的保守语义：

- 单技能：返回技能名
- 多技能：返回 `_MULTI_SKILL`
- 无技能：返回 `None`

但新增一个**仅供注入使用**的方法，不复用提取逻辑：

```python
def detect_latest_skill_for_injection(messages: list[dict[str, Any]]) -> str | None:
    """返回当前上下文最后一个明确生效的技能，仅用于注入，不用于提取。"""
```

原因：

1. **提取阶段**需要保守，避免把混合轮次误写成技能记忆
2. **注入阶段**需要偏向“当前工作上下文”，允许使用更积极的“最新技能”判断

这样可以满足需求 1.7，同时不破坏 PR #298 原本的多技能保护。

## 二、MemoryStore 扩展设计

### 2.1 数据库字段

在 PR #298 已有字段基础上，新增以下列：

```sql
ALTER TABLE memories ADD COLUMN last_hit_at TEXT;
ALTER TABLE memories ADD COLUMN updated_at TEXT;
ALTER TABLE memories ADD COLUMN disabled INTEGER DEFAULT 0;
```

最终表结构逻辑上如下：

| 字段 | 说明 |
|------|------|
| `id` | 主键 |
| `type` | `feedback` / `experience` |
| `content` | 记忆内容 |
| `source_session` | 来源会话 |
| `user_id` | 用户边界 |
| `skill_name` | 技能边界，`NULL` 表示通用记忆 |
| `created_at` | 首次形成该记忆的时间 |
| `updated_at` | 最近一次被合并/编辑的时间 |
| `hit_count` | 命中次数 |
| `last_hit_at` | 最近一次被召回注入的时间 |
| `disabled` | 是否停用 |

### 2.2 时间语义

必须明确区分三个时间：

1. `created_at`：记忆首次产生的时间，**不因去重合并而变化**
2. `updated_at`：记忆内容被编辑或合并的时间
3. `last_hit_at`：记忆最近一次被注入命中的时间

> 去重合并时不能刷新 `created_at`。否则会污染“记忆新鲜度”语义，也会让淘汰策略失真。

### 2.3 MemoryStore 方法拆分

在现有 `add / list_recent / increment_hit_count / count` 基础上，扩展为三类接口。

#### A. 注入查询

```python
def list_for_injection(
    self,
    *,
    user_id: str | None,
    skill_name: str | None,
    limit: int = 20,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """返回 (skill_memories, general_memories)。"""
```

特点：

- `disabled = 0`
- 按 user_id 边界过滤
- 技能记忆与通用记忆分别查询，再在 Python 层做“先技能后通用”的合并
- 合并后统一裁剪到上限

> 不使用单条 `OR` 查询 + `LIMIT`，避免“新通用记忆挤掉旧技能记忆”的问题。

#### B. 去重候选查询

```python
def find_dedupe_candidates(
    self,
    *,
    user_id: str | None,
    skill_name: str | None,
    type: str,
    limit: int = 100,
) -> list[dict[str, Any]]:
    """用于去重判断的候选查询，不参与召回排序。"""
```

特点：

- 与注入排序解耦
- 只按边界和基础时间范围过滤
- 不按“召回价值”裁剪

#### C. 管理接口

```python
def get(id: int, *, user_id: str) -> dict[str, Any] | None
def update(...)
def delete(id: int, *, user_id: str) -> bool
def batch_update_disabled(...)
def list_page(...)
```

### 2.4 `user_id=None` 策略

当前系统仍允许创建 `user_id=None` 的会话，因此必须明确策略：

1. `user_id=None` 记忆继续允许写入，保持本地/TUI/匿名场景兼容
2. `user_id=None` 记忆只参与 `user_id=None` 场景下的内部召回
3. 新增 REST API **不暴露** `user_id=None` 记忆给已登录用户
4. 淘汰按 bucket 分开执行：
   - `user_id=<具体用户>`
   - `user_id IS NULL`

这样可以避免把“匿名本地记忆”错误暴露到用户管理界面，也不破坏现有运行模式。

## 三、召回排序与预算控制（需求 1、2，P0）

### 3.1 注入上限

- 默认注入上限：`20`
- 技能记忆优先占用预算
- 若技能记忆不足，则用通用记忆补齐

合并策略：

```python
skill_memories = query_skill(...)
general_memories = query_general(...)
injected = skill_memories[:limit]
remaining = limit - len(injected)
if remaining > 0:
    injected.extend(general_memories[:remaining])
```

### 3.2 排序维度

每个集合内部按综合分排序。分数由三部分组成：

1. 命中频率
2. 最近命中时间
3. 创建时间

但必须先做归一化，不能直接用原始 `hit_count`。

建议公式：

```sql
(
  MIN(hit_count, 5) / 5.0
) * 0.4
+
(
  1.0 - MIN((julianday('now') - julianday(COALESCE(last_hit_at, created_at))), 30) / 30.0
) * 0.35
+
(
  1.0 - MIN((julianday('now') - julianday(created_at)), 90) / 90.0
) * 0.25
DESC
```

这样避免高频老记忆无限压制新记忆。

### 3.3 命中更新

`increment_hit_count()` 同时更新：

- `hit_count = hit_count + 1`
- `last_hit_at = now`

### 3.4 淘汰机制

新增：

```python
def evict(user_id: str | None) -> int
```

规则：

1. 单个 bucket 上限 100 条
2. 仅淘汰 `disabled = 0` 的活跃记忆
3. 按与召回一致的综合分保留前 100 条
4. 删除剩余条目

触发时机：

- 在 `add()` 成功后执行
- 在 deferred 提取路径中运行，不阻塞用户回复

## 四、写入去重与合并（需求 3，P1）

### 4.1 方案选型

首版采用 **LLM 判断**，原因与原文一致，但实现上做两点修正：

1. 去重使用 `find_dedupe_candidates()`，不复用 `list_for_injection()`
2. 单轮批量提取时，允许一次 LLM 调用处理多条新记忆，减少成本

### 4.2 去重流程

```mermaid
sequenceDiagram
    participant E as Engine finalize
    participant M as MemoryStore
    participant L as Dedupe LLM

    E->>M: find_dedupe_candidates(user_id, skill_name, type)
    M-->>E: candidates
    E->>L: 判断重复/给出 merged_content
    L-->>E: duplicate / match_id / merged_content
    alt duplicate
        E->>M: update(match_id, content=merged_content, updated_at=now)
    else not duplicate
        E->>M: add(...)
    end
```

### 4.3 合并规则

若命中重复：

- 更新 `content`
- 更新 `updated_at`
- 保留原 `created_at`
- 不修改 `hit_count`
- 不修改 `last_hit_at`

这样既保留来源时间，又不让“被合并”伪装成“最近被命中”。

## 五、用户可见可控（需求 4-6，P1）

### 5.1 MemoryStore CRUD

新增方法：

| 方法 | 说明 |
|------|------|
| `get` | 单条读取，按 `user_id` 鉴权 |
| `list_page` | 分页、搜索、筛选 |
| `update` | 编辑内容、技能、类型、disabled |
| `delete` | 单条删除 |
| `batch_update_disabled` | 批量停用/启用 |
| `batch_delete` | 批量删除 |

约束：

1. 所有用户管理写操作必须显式传入 `user_id`
2. SQL 中强制附加 `AND user_id = ?`
3. 不允许通过 API 修改其他用户或 `user_id IS NULL` 的记忆

### 5.2 REST API

新增路由文件：

`server/src/blade_agent/server/routes/memories.py`

接口：

```text
GET    /api/memories
GET    /api/memories/{id}
PUT    /api/memories/{id}
PATCH  /api/memories/{id}
DELETE /api/memories/{id}
POST   /api/memories/batch
```

分页列表支持：

- `keyword`
- `skill_name`
- `type`
- `status` (`active` / `disabled`)
- `offset`
- `limit`

### 5.3 响应模型

```python
class MemoryResponse(BaseModel):
    id: int
    type: Literal["feedback", "experience"]
    content: str
    skill_name: str | None
    created_at: str
    updated_at: str | None
    hit_count: int
    last_hit_at: str | None
    disabled: bool
    source_session: str
```

### 5.4 前端页面

路由：

- `/memories`

页面能力：

1. 列表
2. 搜索
3. 类型筛选
4. 技能筛选
5. 状态筛选
6. 单条编辑
7. 批量删除
8. 批量停用 / 启用

实现方式：

- 数据获取：`useQuery`
- 写操作：`useMutation`
- 页面级状态保存筛选与选中项

展示文案要求：

- `feedback` 显示为“用户反馈”
- `experience` 显示为“试错经验”
- `skill_name is None` 显示为“通用经验”

## 六、记忆使用可解释性（需求 7，P2）

### 6.1 事件设计

新增事件：

```python
emit(
    event_handler,
    "memory:inject:done",
    session_id=session_id,
    chat_run_id=chat_run_id,
    turn_id=turn_id,
    memory_refs=[
        {
            "id": m["id"],
            "content_preview": m["content"][:50],
            "skill_name": m["skill_name"],
        }
        for m in injected
    ],
)
```

若本轮未注入：

```python
emit(
    event_handler,
    "memory:inject:none",
    session_id=session_id,
    chat_run_id=chat_run_id,
    turn_id=turn_id,
)
```

> 必须包含 `chat_run_id` 与 `turn_id`。否则 Projection 层无法稳定把事件附着到对应 assistant turn。

### 6.2 Projection 层

在 `TurnProjection` 中增加：

```python
class MemoryRef(BaseModel):
    id: int
    content_preview: str
    skill_name: str | None

class TurnProjection(BaseModel):
    ...
    memory_refs: list[MemoryRef] | None = None
```

规则：

1. 流式场景：在对应 assistant turn 完成后补齐 `memory_refs`
2. 历史加载：根据持久化事件重建同样的 `memory_refs`

这样满足“流式/历史一致性”要求。

### 6.3 前端展示

assistant turn 头部显示业务语言提示：

- 有技能记忆时：`参考了该技能的历史经验`
- 仅有通用记忆时：`参考了历史经验`
- 无记忆时：不默认展示；若未来提供运行信息面板，可显示“本轮未参考历史经验”

点击后：

- 展开具体记忆预览
- 支持跳转到 `/memories`

## 七、测试策略

| 层 | 测试方式 | 覆盖内容 |
|----|---------|---------|
| Phase 0 回归 | 单元 + 集成 | 恢复 PR #298 的通用/技能注入、fork 透传、多技能提取保护 |
| MemoryStore | 单元测试 | 排序、淘汰、CRUD、disabled 过滤、`user_id` 隔离 |
| 去重 | 单元测试 + mock LLM | duplicate / non-duplicate / merge |
| REST API | FastAPI TestClient | 鉴权、分页、筛选、编辑、删除、批量操作 |
| Projection | 单元测试 | 事件到 turn 的正确绑定 |
| Web | 手动验证 + 关键交互测试 | 列表、筛选、编辑、批量操作、跳转 |

### 7.1 关键回归用例

必须补充以下用例，确保是真正“基于 PR #298 恢复后再扩展”：

1. 主对话无技能时，仅注入通用记忆
2. 主对话进入技能 A 时，注入技能 A 记忆 + 通用记忆，且技能记忆在前
3. 技能 B 记忆不能因创建时间更近而压过技能 A 记忆
4. 子 agent 无技能时继承通用记忆
5. 子 agent 有技能时继承技能记忆 + 通用记忆
6. 多技能轮次不写入技能级记忆
7. 同一用户的去重不跨技能
8. 去重、淘汰、CRUD 都不跨用户

## 八、安全与边界

1. `user_id` 边界是所有读写治理操作的第一过滤条件
2. `skill_name` 只在同一用户边界内参与召回、去重与排序
3. `disabled=1` 的记忆不参与注入、不参与去重候选、不参与活跃记忆淘汰
4. 用户编辑接口必须校验：
   - `content` 非空
   - 长度上限 500
   - `type` 枚举合法
5. 批量操作单次上限 100 条

## 九、实施顺序

### Phase 0：恢复 PR #298 记忆链路

1. 恢复主对话、技能读取、fork 的记忆注入路径
2. 提取阶段恢复 PR #298 的技能检测与多技能保护
3. 引入 `MemoryInjectionCoordinator`

### Phase 1：P0 能力

1. `list_for_injection` 与技能优先合并策略
2. 综合评分、`last_hit_at`
3. `disabled`
4. 淘汰机制

### Phase 2：P1 能力

1. 去重候选查询与 LLM 合并
2. CRUD 与 REST API
3. Web 记忆管理页面

### Phase 3：P2 能力

1. 注入事件
2. Projection 扩展
3. 前端可解释性展示
