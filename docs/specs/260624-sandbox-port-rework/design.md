# 技术设计：沙盒端口机制重构

## 架构概览

本次重构围绕一个核心改变：**消除容器内外端口号的间接层**。所有变更都是这个核心改变的推论。

```mermaid
graph TD
    subgraph "现状（砍掉）"
        A1[SQLite 端口池] -->|allocate| A2[sandbox-ports.json]
        A2 -->|read| A3[容器创建: -p 30020:5000]
        A2 -->|read| A4[提示词: 内部5000=外部30020]
        A5[reaper] -->|on_reap| A1
    end

    subgraph "新方案"
        B1[SQLite 端口池] -->|allocate| B3[容器创建: -p 21345:21345]
        B1 -->|read| B4[提示词: 端口21345]
        B5[reaper] -.->|不再释放端口| B1
        B6[会话删除] -->|release| B1
        B7[端口池耗尽] -->|LRU回收| B1
    end
```

## 变更清单

### 变更 1：端口池常量与分配逻辑（R-01, R-04, R-05, R-06）

**文件**: `server/src/blade_agent/services/sandbox_port_pool.py`

**改什么**:
- 常量：`HOST_PORT_START = 21000`, `HOST_PORT_END = 25000`, `DEFAULT_ALLOCATION_COUNT = 3`
- 删除 `CONTAINER_PORT_START` 常量（同号映射不再需要）
- `allocate()` 返回的 `PortBinding`：`container_port == host_port`（不再从 5000 起始递增）
- `_init_port_table()` 初始化时不预填 container_port（分配时直接 `container_port = host_port`）
- `allocate()` 查询空闲端口时必须限定 `host_port BETWEEN ? AND ?`，防止旧 30000-30499 行被重新分配
- 启动时不删除旧范围行（已分配的留作历史兼容读取），但不参与新分配

**bind 探测优化**: 现有 `_detect_unavailable_host_ports()` 对全段逐个 bind 探测，端口段从 500 扩大到 4000 后成本过高。改为**懒探测**：先查已分配（有则直接返回），新分配时只对候选连续块探测，失败跳到下一块。

### 变更 2：reconcile 语义变更（R-02, R-09）

**文件**: `server/src/blade_agent/services/sandbox_port_pool.py`

**改什么**:
- `reconcile()` 不再按 Docker 容器存活状态清理端口
- 改为按 sessions 表存在性清理：只释放"session_id 不在 sessions 表中"的端口（即会话已被真正删除但端口未释放的残留）
- 同一连接查 `sandbox_port_pool` 和 `sessions` 表（同库），避免跨连接事务问题

**文件**: `server/src/blade_agent/server/app.py`

**改什么**:
- 启动期 reconcile 传入的不再是 alive container session_ids，而是 sessions 表中所有 session_id
- reaper 的 `on_reap` 不再传 `port_pool.release`

### 变更 3：会话创建时统一分配端口（R-05）

**文件**: `server/src/blade_agent/server/routes/sessions.py`

**改什么**:
- 删除 `if solution_id == "vibe-coding-v2"` 条件判断（约 L418）
- 所有会话创建时统一调用 `port_pool.allocate(sid, 3)`
- 删除 `write_sandbox_ports` JSON 写入调用

### 变更 4：删除 JSON 快照，host 直读 SQLite（R-06）

**文件**: `host/src/blade_agent/host/sessions/manager.py`

**改什么**:
- 删除 `_sandbox_ports_path()`、`write_sandbox_ports()`
- `read_sandbox_ports()` 改为查询 `sandbox_port_pool` 表：`SELECT host_port, container_port FROM sandbox_port_pool WHERE session_id = ? ORDER BY host_port`
- 在 SessionManager 中注入 db_path，用 `sqlite3.connect` 只读查询，避免耦合 SessionIndex 的内部实现

**消费方不变**（它们调用 `read_sandbox_ports` 的接口不变）:
- `_engine_runtime.py:128` 容器端口绑定
- `port_context.py` 提示词端口上下文
- `sessions_helpers.py` / `sessions.py:264` 前端查询

### 变更 5：PortMapping 简化 + 模板更新（R-07）

**文件**: `host/src/blade_agent/host/solutions/prompt_renderer.py`

**改什么**:
- `PortMapping` 新增 `port` 属性（= host_port = container_port），保留旧字段向后兼容但标记 deprecated
- `as_mapping()` 输出新增 `port` 字段

**文件**: `host/src/blade_agent/host/orchestrator/port_context.py`

**改什么**:
- `build_sandbox_port_mappings()` 构建 PortMapping 时 `container_port == host_port`（因为数据源已变）
- access_url 构建逻辑不变

**文件**: `host/src/blade_agent/host/solutions/builtin/vibe-coding-v2/roles/default/AGENTS.md.j2`（及其他使用端口的模板）

**改什么**:
- 端口表只展示 `port` 和 `access_url`，不再出现"容器内端口"/"外部端口"的翻译表述
- 智能体被告知"直接在 `0.0.0.0:<port>` 监听"

**文件**: `host/src/blade_agent/host/orchestrator/prompt.py`

**改什么**:
- `_normalize_sandbox_ports()` 适配新 PortMapping

### 变更 6：Reaper 解耦端口释放（R-02, R-09）

**文件**: `server/src/blade_agent/server/app.py`

**改什么**:
- 现状 L209：`reap_sandbox_orphans(on_reap=get_sandbox_port_pool().release)`
- 新方案：`reap_sandbox_orphans()` 不传 on_reap（或传 None）
- 容器被回收时不再释放端口

### 变更 7：端口释放与回收（R-02, R-03）

**文件**: `server/src/blade_agent/server/routes/sessions.py`

**改什么**:
- 会话删除时：无条件释放端口（当前仅对非持久会话释放）

**文件**: `server/src/blade_agent/services/sandbox_port_pool.py`

**新增方法**: `reclaim_ports(needed: int, db_path: str) -> int`
- 事务边界：在同一 SQLite 连接内完成候选查询和释放，避免跨连接锁问题
- 直接查 `sessions` 表（同库）获取 `is_pinned` 和 `last_sequence`，不依赖 SessionIndex
- SQL: `SELECT s.id FROM sessions s JOIN sandbox_port_pool p ON s.id = p.session_id WHERE s.is_pinned = 0 GROUP BY s.id ORDER BY s.last_sequence ASC`
- 逐个释放直到可用端口 >= needed
- 所有候选都置顶时：抛异常（端口真的不够了，不能回收置顶会话）

**触发时机**: 在 `allocate()` 发现可用端口不足时调用 reclaim，然后重试分配

### 变更 8：端口变化通知（R-08）

**持久化变化记录**（解决 hook 实例不持久的问题）：

在 `sandbox_port_pool` 表同库新增表或在现有表加列：
```sql
-- 方案：在 sandbox_port_pool 表所在库新增通知表
CREATE TABLE IF NOT EXISTS sandbox_port_change_notifications (
    session_id TEXT NOT NULL,
    old_ports TEXT NOT NULL,   -- JSON: [21345, 21346, 21347]
    new_ports TEXT NOT NULL,   -- JSON: [21400, 21401, 21402]
    created_at REAL NOT NULL,
    consumed_at REAL,          -- NULL = 未消费
    PRIMARY KEY (session_id, created_at)
);
```

**写入时机**: 在 `reclaim_ports` + 重新 `allocate` 完成后，如果某会话的端口发生了变化，写入通知记录。

**文件**: 新建 `host/src/blade_agent/host/orchestrator/port_change_hook.py`

**实现**:
```python
class PortChangeNotificationHook:
    """消费端口变化通知，注入一次性 system reminder。"""

    def __init__(self, session_id: str, db_path: str):
        self._session_id = session_id
        self._db_path = db_path

    async def prepare_llm_request(self, request: LlmRequestHookInput):
        # 查询未消费的通知
        notification = self._consume_notification()
        if notification:
            reminder = f"端口已变更：旧端口 {notification['old_ports']} → 新端口 {notification['new_ports']}"
            messages = list(request.messages) + [system_reminder(reminder)]
            return LlmRequestHookOutput(messages=messages, changed=True)
        return None

    def _consume_notification(self):
        # 查询 consumed_at IS NULL 的记录，标记 consumed_at = now，返回内容
        ...
```

**注册**: 在 `chat.py` 的 hook 注册位置（约 L601-614），独立于 CompressLlmRequestHook 注册（不依赖 compactor 是否启用）。

### 变更 9：前端端口查询路由简化

**文件**: `server/src/blade_agent/server/routes/sessions.py`

**改什么**:
- `_session_host_port_map()` 简化：不再聚合两个来源（port_pool + json），统一从 port_pool 查询
- session detail 返回的端口信息格式保持不变（前端兼容）

### 变更 10：vibe_coding 段重叠处理

**决策**: 用户拍板"暂不管冲突"，靠 bind 探测跳过已占用端口。

**补充措施**:
- 启动时日志/告警：检测 21000-25000 段内是否有非本端口池占用的监听端口，打 WARNING 日志
- 不作为硬阻断，不影响启动

### 变更 11：测试更新

**需要更新的现有测试**:
- `tests/test_sandbox_port_pool.py` — 更新端口范围断言（30000→21000）、同号映射、reconcile 新语义
- `tests/test_server_sessions_routes.py` — 删除 JSON fallback 断言、更新端口映射格式
- `tests/test_fork_prompt_cwd.py` — 更新 PortMapping 字段
- `tests/test_orchestrator_prompt.py` — 更新端口相关断言

**需要新增的测试**:
- 同号映射：allocate 返回 container_port == host_port
- 全类型会话分配：所有 solution_id 都分配 3 个端口
- reaper 不释放端口：容器回收后端口仍在
- 会话删除释放端口：delete_session 后端口回池
- 池耗尽回收：跳过 pinned，按 last_sequence ASC 回收
- 端口变化通知：变化后出现一次 reminder，不进历史，后续轮不重复
- reconcile 新语义：只清理 sessions 表中不存在的会话端口

## 数据流（新方案）

```
会话创建
  → port_pool.allocate(sid, 3)  写 SQLite
  → 返回 [(21345, 21345), (21346, 21346), (21347, 21347)]

沙盒容器创建
  → read_sandbox_ports(sid)  读 SQLite
  → docker run -p 21345:21345 -p 21346:21346 -p 21347:21347

提示词构建
  → read_sandbox_ports(sid)  读 SQLite
  → build_sandbox_port_mappings → PortMapping(port=21345, access_url="http://host:21345")
  → 模板: "你有 3 个端口可用: 21345, 21346, 21347，直接监听 0.0.0.0:<port>"

容器回收（idle）
  → reaper 杀容器
  → 不释放端口 ✓

容器重建
  → read_sandbox_ports(sid)  读 SQLite（端口不变）
  → docker run -p 21345:21345 ...  ✓ 端口一致

会话删除
  → port_pool.release(sid)  释放端口 ✓

端口池耗尽
  → allocate 发现不足 → reclaim_ports(needed=3)
  → 查 sessions 表：未置顶 + last_sequence ASC
  → 逐个 release → 重试 allocate
  → 如果新端口 != 该会话旧端口 → 写 port_change_notifications

启动对账
  → reconcile：查 sandbox_port_pool 中 session_id 不在 sessions 表的 → 释放
  → 清理已删除会话的残留端口
```

## 安全考虑

- bridge 网络模式保持不变，沙盒隔离不受影响（对比 host 网络已否决）
- 端口段 21000-25000 < 32768，不与 ephemeral range 冲突
- 回收器按 `blade.session_id` label 识别，向后兼容老容器
