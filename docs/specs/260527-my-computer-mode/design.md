# 技术设计：我的电脑模式

## 1. 架构概览

```
┌─────────────────────────────────────────────────────────────┐
│ Web (HomeInput toggle + Sidebar icon + Reset entry)         │
│   └─ config-store.ts (preference cache)                     │
│   └─ user-preferences API client                            │
└────────────────────┬────────────────────────────────────────┘
                     │ REST
┌────────────────────▼────────────────────────────────────────┐
│ Server (routes)                                              │
│   ├─ /api/users/me/preferences (GET/PUT)                    │
│   ├─ /api/sessions POST (carries is_persistent)             │
│   ├─ /api/users/me/reset-computer (POST)                    │
│   └─ SDK gate: 判定来源 → 决定是否允许 is_persistent=true   │
└────────────────────┬────────────────────────────────────────┘
                     │ engine.create_session(is_persistent)
┌────────────────────▼────────────────────────────────────────┐
│ Host                                                         │
│   ├─ sessions/index.py  (schema +is_persistent)             │
│   ├─ engine.py  (装配时把 is_persistent 传给 sandbox)        │
│   └─ sandbox/docker.py                                       │
│       ├─ 命名分支:  blade-user-{uid}-{type}  vs  现状        │
│       ├─ HOME 卷分支: named volume  vs  容器层               │
│       ├─ 资源限制分支: 1G/768M / shares / storage_opt        │
│       ├─ stop 分支:   docker stop  vs  docker rm -f          │
│       ├─ reap 分支:   到期 stop  vs  到期 rm                 │
│       └─ reset_user_computer():  rm container + volume      │
└─────────────────────────────────────────────────────────────┘
```

**核心抽象不变**：`DockerSandboxProvider` 仍然是 session 粒度的实例（一个 session 对应一个 provider 对象），但内部的容器复用策略变了 —— 持久模式时 `_ensure_container` 会找到 `blade-user-{uid}-{type}` 这个全局共享容器并复用，临时模式保持现状。

## 2. 数据模型变更

### 2.1 sessions 表

新增一列：

```sql
ALTER TABLE sessions ADD COLUMN is_persistent INTEGER DEFAULT 0;
```

**完整迁移涉及点**（任一遗漏会运行时崩，因为现有代码用固定 tuple 解包）：

- `_ensure_column("is_persistent", "INTEGER DEFAULT 0")` 加 schema
- `_SELECT_COLUMNS` 常量加 `is_persistent`
- `_row_to_info` / `_row_to_session` 解包时新增字段
- `SessionRow` / `SessionInfo` dataclass 加 `is_persistent: bool = False`
- `create()` INSERT 语句加列 + 参数
- 所有 list / search 查询的 SELECT 列对齐
- API 序列化（pydantic / arktype schema）暴露字段

**禁止双 schema** —— 本项目无线上历史数据，迁移一步到位。

### 2.2 user_preferences

不改 schema，沿用现有 `(user_id, key, value)` 三元组。

- Key: `sandbox.persistent_default`
- Value: `"true"` / `"false"`
- 未写入时按 `false` 处理

## 3. 后端：Sandbox 改造

### 3.1 DockerSandboxProvider 入参扩展

```python
class DockerSandboxProvider:
    def __init__(
        self,
        ...,
        user_id: str | None = None,        # 新增
        is_persistent: bool = False,        # 新增
    ) -> None: ...
```

`is_persistent=True` 时 `user_id` 必填（运行时断言），否则无法定位共享容器。

### 3.2 命名分支

`_build_container_name` 重写为函数式辅助 + 在 `_create_container` 内分发：

```python
def _build_container_name(self, sandbox_type: str) -> str:
    if self._is_persistent:
        return f"blade-user-{sanitize(self._user_id)}-{sanitize(sandbox_type)}"
    # 现状逻辑
    return f"blade-{session}-{type}-{short}"
```

持久模式无 random suffix，容器名 = 用户 × type 全局唯一 key。

### 3.3 _ensure_container 复用逻辑

持久模式下增加"查找已存在容器"分支：

```
1. _containers[type] 已有引用 + 健康 → 直接返回
2. 否则 client.containers.get(name):
   - 容器存在 + running     → 注册到 _containers，递增租约，返回
   - 容器存在 + stopped     → docker start，注册，递增租约，返回
   - 容器不存在 (NotFound)  → 走 _create_container 新建
3. 拿到容器后：刷新 last_active label，挂回 _containers
```

**并发保护**：

- 持久模式：module 级 `_persistent_container_locks: dict[tuple[str, str], asyncio.Lock]`（key = (user_id, type)）作为**进程内全局锁**，临时模式沿用 `_container_locks` 实例锁
- 锁顺序固定：**先获取全局锁 → 再操作 `_containers` 实例状态 → 再调 Docker API**。reset / reap 不能反向拿锁
- **Docker name 冲突重试**：即便有全局锁，多 server 实例 / 进程重启时仍可能并发 `containers.run`。捕获 `docker.errors.APIError` 中的 `Conflict`（name already in use），重试 `containers.get(name)`，最多 3 次

```python
async def _ensure_persistent_container(self, sandbox_type: str):
    name = self._build_container_name(sandbox_type)
    async with _persistent_container_locks.setdefault((self._user_id, sandbox_type), asyncio.Lock()):
        try:
            container = await _to_thread(client.containers.get, name)
            if container.status != "running":
                await _to_thread(container.start)
        except NotFound:
            for attempt in range(3):
                try:
                    container = await self._create_container(sandbox_type)
                    break
                except APIError as e:
                    if "Conflict" in str(e) and attempt < 2:
                        container = await _to_thread(client.containers.get, name)
                        break
                    raise
        await self._acquire_lease(container)   # 见 §3.7
        return container
```

### 3.4 挂载分支

`_create_container` 的 volumes 字典：

```python
if self._is_persistent:
    volumes[f"blade-home-{user_id}"] = {"bind": "/root", "mode": "rw"}
# 临时模式不挂 HOME，保持现状
```

named volume 在 `containers.run` 时自动创建（docker-py 行为），不需要显式 `volumes.create()`。

### 3.5 资源限制

`run_kwargs` 增加（两档可通过 `SandboxConfig` 覆写）：

```python
if self._is_persistent:
    mem_limit, cpu_shares, disk = "1g", 1024, "8G"
else:
    mem_limit, cpu_shares, disk = "768m", 512, "5G"

run_kwargs.update({
    "mem_limit": mem_limit,
    "cpu_shares": cpu_shares,
    "pids_limit": 512,
})

# storage_opt 仅在 driver 支持时启用
if self._storage_quota_supported():
    run_kwargs["storage_opt"] = {"size": disk}
```

`_storage_quota_supported()` 通过 `docker info` 缓存查 storage_driver + backing fs，不支持时 warning。

### 3.6 Label

`_create_container` 的 labels 字典新增：

```python
labels = {
    LABEL_SESSION: self._session_id,
    LABEL_TYPE: sandbox_type,
    LABEL_LAST_ACTIVE: str(time.time()),
    LABEL_PERSISTENT: "true" if self._is_persistent else "false",
    LABEL_USER_ID: self._user_id or "",        # 持久模式必填
}
```

`reap_orphans` 据此分流。

### 3.7 stop 分支 + 活跃租约（重要修订）

**问题**：同一用户多个 session 同时活跃时，仅靠"心跳时间戳"无法判断容器是否还有引用者 —— 任一 session 结束更新心跳，会被误认为还活跃；反之 reap 看到心跳过期就停容器，正在用的 session 会被打断。

**方案：引用计数租约**

容器上加一个 label 维护活跃 session 数：

```
LABEL_ACTIVE_LEASES = "blade.active_leases"   # 整数字符串
```

- `_acquire_lease(container)`：原子 +1（通过 docker labels 不能原子改 → 改用容器内文件 `/tmp/.blade_leases` + `flock` 或 redis；最简实现是 **provider 进程内维护 `_lease_counts: dict[container_name, int]`，重启后由当前 running session 数恢复**）
- `_release_lease(container)`：原子 -1，归零时**仍不停容器**，只刷新 last_active 让 reap 走 idle 路径
- **reap 判定**：`active_leases == 0 AND idle > 1800` → stop。`active_leases > 0` → 任何 idle 时间都不动它

**进程内租约的不足**：单 server 进程重启后租约丢失，容器 label 上残留旧的 `active_leases` 数。

**简化策略（落地选择）**：不做启动恢复。重启场景下：
- 所有 sandbox provider 实例会重新装配，重启前的 `active_leases` 计数都已无效
- 用户重连时新 session 创建，会重新 `acquire_lease` 把租约累加上去
- 容器仍在 running，下次 `_ensure_persistent_container` 复用，状态保留
- 唯一边界：若用户**没有**重连，且 reap 早于用户重连触发，且陈旧 label 还显示 `active_leases > 0`，会被错误地保留——这是"保守误差"方向，可接受

生产是单进程，先接受这个简化。如果未来出现租约 leak 问题再补启动恢复逻辑。

**stop() 实现**：

```python
async def stop(self) -> None:
    for container in self._containers.values():
        if self._is_persistent:
            await self._release_lease(container)
            # 不 stop、不 rm，让 reap 在 idle 到期后再处理
            continue
        await _to_thread(container.remove, force=True)
```

### 3.8 reap_orphans 分支

按 label + 租约分流（见 §3.7）：

```python
for container in candidates:
    is_persistent = labels.get(LABEL_PERSISTENT) == "true"
    active_leases = int(labels.get(LABEL_ACTIVE_LEASES, "0"))
    idle = now - last_active

    if is_persistent:
        # 有活跃租约 → 任何 idle 时间都不动
        if active_leases > 0:
            continue
        if idle > 1800 and container.status == "running":
            await _to_thread(container.stop, timeout=10)
            # 不 rm，保留容器层和 named volume
    else:
        if idle > 1800:
            await _to_thread(container.remove, force=True)
```

阈值都用现有 `session_cleanup_timeout_sec`，必要时未来分两个 config key。

### 3.9 reset_user_computer（修订：强清理顺序 + 失败语义）

新增 module-level 函数：

```python
async def reset_user_computer(user_id: str, client: docker.DockerClient) -> ResetResult:
    """
    严格清理顺序：必须先 rm 所有引用容器，再 rm volume，否则 volume.remove 会失败。

    1. 双重定位引用容器：
       a. 按 label=blade.user_id={user_id} + label=blade.persistent=true 列容器
       b. 再 inspect named volume blade-home-{user_id}，确认 Mounts 里的容器都涵盖
       两个列表并集才是要清理的目标，避免漏掉 label 异常的容器
    2. 对每个目标容器：container.remove(force=True)（含 running 容器）
       任一 remove 失败 → 不继续，返回 ResetResult(success=False, failed_container=...)
    3. 全部容器 remove 成功后，client.volumes.get(name).remove(force=True)
       NotFound → 视为已清理
       仍 InUse → 说明步骤 1 漏了容器，返回 success=False
    4. 清理 deps_install memo 中所有 user_id 相关条目（best-effort，不影响 success 判定）
    5. 通知 session_index 把该 user 的 is_persistent=true 且 status=active 的 session 标记为 terminated

    返回: ResetResult(success, removed_containers, removed_volume, cleared_memo, error_msg)
    """
```

**Server 层语义**：reset 失败时 API 返回 409 Conflict，而不是 200 假成功。前端展示具体错误信息。

由 server 层 `/api/users/me/reset-computer` 路由调用，调用前先终止所有 active 持久 session（engine.terminate_session）。

### 3.10 deps_install memo key

临时模式：保持 `(container_id, image_digest, sandbox_type, cache_key)`。
持久模式：换成 `("user-" + user_id, image_digest, sandbox_type, cache_key)`，跨容器生命周期持续命中。

## 4. 后端：Engine 装配

`engine.py` 的 `_create_sandbox_provider`（行号 822 附近）：

```python
def _create_sandbox_provider(self, session_row: SessionRow) -> ...:
    return DockerSandboxProvider(
        ...,
        user_id=session_row.user_id,
        is_persistent=session_row.is_persistent,
        ...,
    )
```

session 创建链路（`_engine_session_create.py`）接收 `is_persistent` 入参，写入 SessionRow。

## 5. 后端：Server / API

### 5.1 POST /api/sessions 扩展

请求体新增 `is_persistent: bool = False`（pydantic / Arktype 加字段，默认 False）。

**SDK 入口限制（极简方案）**

服务端**不做**来源判定。仅依靠两点：

1. **SDK 不暴露字段**：`@blade-hq/agent-kit` 的 TS / Python SDK 在 `createSession` 类型签名中**不包含** `is_persistent`，第三方接入方编译/静态检查阶段就拿不到这个开关
2. **server 默认 false**：请求体未携带字段 → 按 `False` 处理，与 SDK 行为一致

实现上只是把字段加到 pydantic / Arktype schema：

```python
class CreateSessionRequest(BaseModel):
    ...
    is_persistent: bool = False    # 默认 false；SDK 不会传，BA 前端会传
```

**理由**：
- 比基于 cookie / `auth_type` 的判定简单一个量级，没有误判风险
- 即便 BA 前端的 API key 调用方（如果有）想用，只要前端代码传字段就生效 —— 这种"未来可能扩展"的场景留给后续按需收紧

### 5.2 GET/PUT /api/users/me/preferences/sandbox.persistent_default

走现有 `user_preferences` 表的通用读写接口（`auth.py:272`）。若已有通用 endpoint，直接复用；否则封一个专用 endpoint：

```
GET  /api/users/me/preferences/sandbox.persistent_default
  → {"value": "true"} | {"value": "false"} | 404
PUT  /api/users/me/preferences/sandbox.persistent_default
  body: {"value": "true" | "false"}
```

### 5.3 POST /api/users/me/reset-computer

```
POST /api/users/me/reset-computer
  → 200 {"removed_containers": N, "removed_volume": true, "cleared_memo": N}
```

流程：
1. 从 session_index 找该 user 所有 `is_persistent=true` 且 status=active 的 session
2. 对每个 session 调 engine 的 `terminate_session()`
3. 调 `reset_user_computer(user_id, docker_client)`
4. 返回统计

## 6. 前端：Web 改造

### 6.1 偏好 store

`web/apps/web/src/stores/config-store.ts` 加 slice：

```typescript
persistentDefault: boolean
hydratePersistentDefault: () => Promise<void>   // 启动时拉
setPersistentDefault: (v: boolean) => Promise<void>  // 写后端
```

底层 API client 走标准 `fetch` 包装 + Arktype schema 校验。失败时降级到内存（不阻塞）。

### 6.2 HomeInput.tsx toggle

在 `web/apps/web/src/components/home/HomeInput.tsx:701` 右侧按钮组前插入：

```tsx
<button
  type="button"
  onClick={() => setPersistentDefault(!persistentDefault)}
  onMouseEnter={...}
  className={cn(
    "h-[34px] px-3 rounded-full text-sm transition-colors",
    persistentDefault
      ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
      : "border border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] hover:border-[hsl(var(--ring))]"
  )}
>
  <ComputerIcon className="h-4 w-4 mr-1.5 inline" />
  我的电脑
</button>
```

Tooltip 用项目已有的 Tooltip 组件（看下现有 ❓ 按钮的实现，复用）。

发送消息时把 `persistentDefault` 透传给 session 创建：

```typescript
createSession({ ...args, isPersistent: persistentDefault })
```

### 6.3 侧边栏图标

找到 session 列表组件（探索阶段未深入，编码时定位，应该在 `web/apps/web/src/components/` 下某处渲染 session list），在 `is_persistent=true` 的条目上加个 `<ComputerIcon class="h-3.5 w-3.5" title="我的电脑（持久会话）..." />`。

需要 session 列表 API 返回 `is_persistent` 字段（server 端确保 serialize 出来）。

### 6.4 重置入口

放设置 / 个人中心。位置在编码阶段定，弹窗用现有 Dialog 组件。

### 6.5 会话内顶部标识

进入持久会话后，chat header 区域显示"我的电脑"chip 标识。简单实现 —— 读 session.is_persistent 加条件渲染。

## 7. 资源 / 部署考虑

- **bladeai 服务器现状**：4-5G 可用给 sandbox。5 用户全持久 = 5G 顶满。临时容器是消耗品，但可能与持久并存 → 实际可能会触发 OOM，需要前端 OOM 错误提示能力（需求 5.5）
- **cpu_shares 不是硬上限**：单容器爆 CPU 时仍可能吃满。**启动时预检** —— `engine` 装配时检查 `docker info` 的 NCPU / MemTotal，与配置的资源参数比对，记录 warning。后续做监控告警（出本期范围）
- **storage_opt 支持预检**：启动时执行：
  ```python
  info = client.info()
  driver = info.get("Driver")
  backing = info.get("DriverStatus", []) # 含 Backing Filesystem
  storage_quota_supported = driver == "overlay2" and any("xfs" in str(v) or "btrfs" in str(v) for _, v in backing)
  ```
  不支持时启动 warning，运行时 storage_opt 不下发；后续做监控告警补足。docker 29 的 `overlayfs` driver 与 `overlay2` 是不同实现，需要单独适配（最坏情况是降级为软约束）
- **#797 reap bug**：本方案上线**前必修**

## 8. 测试策略

### 8.1 单元测试

- `host/tests/test_docker_persistent.py`（新文件）
  - mock docker client，断言持久模式生成的容器名 / labels / volumes / 资源参数
  - 断言 reset_user_computer 调到正确的 docker API
  - 断言 reap 分流正确
- `host/tests/test_sessions_index.py` 加 case：is_persistent 字段读写

### 8.2 集成测试

- `tests/test_session_create_persistent.py`
  - 真实 docker 启容器：临时模式 → stop 后容器消失
  - 持久模式 → stop 后容器仍在；再 ensure 复用同一容器；in-container 写文件 → reset 后消失

### 8.3 SDK 兜底测试

- `server/tests/test_sdk_persistent_guard.py`
  - 带 cookie → `is_persistent=true` 生效
  - 带 API key 无 cookie → `is_persistent=true` 被忽略，响应带提示

### 8.4 前端测试

- HomeInput toggle 状态切换 → 调用 preference API → store 更新
- session list 渲染电脑图标
- 失败降级到内存

### 8.5 手工 E2E

清单（覆盖核心路径，编码完成后执行）：

1. 默认状态：toggle 不选中，新会话临时容器
2. 选中后发消息：容器命名 `blade-user-xxx-default`，挂 named volume
3. 在持久会话内 `apt install fzf`，结束会话
4. 再开新会话（持久）：`which fzf` 仍在 → ✅
5. 30 分钟空闲：容器 stopped，volume 仍在
6. 再次发消息：容器 start，状态保留
7. 重置我的电脑：容器 + volume 全消失
8. SDK 调用带 is_persistent=true → 服务端忽略，创建临时
9. 跨设备登录：偏好保持

## 9. 风险与缓解

| 风险 | 缓解 |
|---|---|
| named volume 磁盘膨胀 | 重置入口 + 后续监控告警 |
| 5 用户全持久 OOM | 监控 + 必要时下调 `mem_limit` 或激进 stop（10 分钟） |
| `storage_opt` driver 不支持 | 启动时检测并 warning，磁盘配额暂时软约束 |
| SDK 来源识别误判 | 静默降级 + 响应字段提示 + server log，便于排查 |
| 持久容器累积"脏状态"难以复现 bug | 提供重置入口 |
| #797 未修上线会让僵尸更糟 | 顺序依赖，写到上线 checklist |

## 10. 文件清单

**新增**：
- `docs/specs/260527-my-computer-mode/{requirements,design,tasks,review,reflection}.md`
- `host/tests/test_docker_persistent.py`
- `server/tests/test_sdk_persistent_guard.py`
- `tests/test_session_create_persistent.py`
- 前端 API client + store slice（具体位置见 6.1）
- `server/src/blade_agent/server/_request_source.py`（来源判定，可选合并到 auth_setup）

**修改**：
- `host/src/blade_agent/host/sandbox/docker.py`（主要改动）
- `host/src/blade_agent/host/sessions/index.py`（schema + dataclass）
- `host/src/blade_agent/host/engine.py` / `_engine_session_create.py`（装配）
- `server/src/blade_agent/server/routes/sessions.py`（is_persistent 字段 + SDK gate）
- `server/src/blade_agent/server/routes/users.py` 或类似（preferences + reset endpoint）
- `web/apps/web/src/components/home/HomeInput.tsx`（toggle）
- `web/apps/web/src/stores/config-store.ts`（偏好 slice）
- session 列表组件（电脑图标）
- chat header 组件（标识）

预估文件数 18-22 个。

## 11. 关键决策对应表（与 requirements.md 一致）

| 决策 | 落地位置 |
|---|---|
| D-01 跨设备偏好 | §5.2 user_preferences API |
| D-02 模式固定 | §2.1 schema + §6.2 创建时绑定 |
| D-03 资源额度 | §3.5 资源限制 |
| D-04 永不自动 rm | §3.8 reap 分支 |
| D-05 user 全局单例 | §3.2 命名 + §3.3 全局锁 |
| D-06 named volume | §3.4 挂载分支 |
| D-07 重置语义 | §3.9 + §5.3 reset endpoint |
| D-08 SDK 兜底 | §5.1 + 需求 8 |
