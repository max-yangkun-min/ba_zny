# 应用开发 v2 技术设计

> 本文的提示词组装描述已被 [Prompt / Context Assembly](../260817-prompt-context-assembly/) 取代：Solution `AGENTS.md.j2` 正文和动态运行环境现在进入 sourced User Context，不再拼入 system prompt。本文其余产品与部署决策保留为历史记录。

## 架构概览

```
┌─────────────────────────────────────────────────────────────┐
│  vibe-coding-v2 Session                                     │
│                                                             │
│  ┌──────────────────────────────────────────────────┐       │
│  │  Docker 容器（DockerSandboxProvider 创建）        │       │
│  │                                                  │       │
│  │  - 智能体 bash 通过 docker exec 进入             │       │
│  │  - 用户应用进程（npm dev / uvicorn）跟智能体同居  │       │
│  │  - 容器内端口 5000-5004 → publish 到宿主         │       │
│  │  - workspace 挂载到 /workspace                   │       │
│  └──────────────────────────────────────────────────┘       │
│                       │                                     │
│                       │ publish ports                       │
│                       ▼                                     │
│  ┌──────────────────────────────────────────────────┐       │
│  │  端口池（sqlite 表）                              │       │
│  │  - 30000-30499 共 500 个宿主端口                  │       │
│  │  - 每 session 分配 5 个                          │       │
│  │  - reap_orphans 回收容器时同步释放               │       │
│  └──────────────────────────────────────────────────┘       │
└─────────────────────────────────────────────────────────────┘

提示词渲染路径：
SessionCreate → PortPool.allocate(5) → 启容器（带 publish）→
  ChatOrchestrator → PromptBuilder.build_prompt →
    SolutionRenderContext(... sandbox_ports=[(host, container), ...]) →
      Jinja 渲染 AGENTS.md.j2 → 注入智能体首条系统提示
```

## 数据模型

### 端口池表（sqlite）

放在现有 server 的 sqlite 实例里（跟 SessionIndex 同库或独立表）。

```sql
CREATE TABLE sandbox_port_pool (
  host_port      INTEGER PRIMARY KEY,           -- 30000-30499
  session_id     TEXT,                           -- NULL = 未分配
  container_port INTEGER,                        -- 5000-5004
  allocated_at   REAL,
  released_at    REAL
);
CREATE INDEX idx_sandbox_port_session ON sandbox_port_pool(session_id);
```

启动时若表为空，初始化插入 500 行（host_port 30000-30499，其他字段 NULL）。

## 文件清单

### 新建

| 路径 | 用途 |
|---|---|
| `host/src/blade_agent/host/solutions/builtin/vibe-coding-v2/solution.yaml` | Solution manifest（D-11） |
| `host/src/blade_agent/host/solutions/builtin/vibe-coding-v2/roles/default/role.yaml` | 默认角色配置 |
| `host/src/blade_agent/host/solutions/builtin/vibe-coding-v2/roles/default/AGENTS.md.j2` | 智能体提示词模板（D-05, D-12） |
| `host/src/blade_agent/host/solutions/builtin/vibe-coding-v2/roles/default/init/run.sh` | 复制骨架代码到 workspace（D-08） |
| `host/src/blade_agent/host/solutions/builtin/vibe-coding-v2/template/frontend/` | Vite + React 骨架 |
| `host/src/blade_agent/host/solutions/builtin/vibe-coding-v2/template/backend/` | FastAPI 骨架 |
| `server/src/blade_agent/services/sandbox_port_pool.py` | 端口池分配/释放服务（D-03, D-04） |
| `web/apps/web/src/components/studio/vibe-coding-v2/AccessUrlPanel.tsx` | 应用访问地址展示组件（需求 4） |

### 修改

| 路径 | 改动 |
|---|---|
| `host/src/blade_agent/host/sandbox/docker.py` | `_create_container` 接受 `port_bindings` 参数；`reap_orphans` 回收后回调端口池释放 |
| `host/src/blade_agent/host/solutions/prompt_renderer.py` | `SolutionRenderContext` 增加 `sandbox_ports: tuple[PortMapping, ...]` 字段 |
| `host/src/blade_agent/host/orchestrator/prompt.py` | 构造 `SolutionRenderContext` 时传入端口表（数据来源：session metadata） |
| `host/src/blade_agent/host/engine.py` | `_create_sandbox_provider` 在 solution 为 vibe-coding-v2 时传入端口绑定 |
| `server/src/blade_agent/server/routes/sessions.py`（或对应创建路由） | session 创建时分配端口；删除时释放 |
| `server/src/blade_agent/server/app.py` | 启动时初始化端口池表 + 启动对账（孤立端口释放） |
| `web/apps/web/src/components/session/SessionDropdown.tsx` | 无需改，通用 Solution 流程会自动列出 v2 |
| `web/apps/web/src/App.tsx` 或对应路由 | 在 session 详情面板挂载 AccessUrlPanel |

### 不动

- 旧 vibe-coding 所有代码（`server/services/vibe_coding.py`、`routes/vide_coding.py`、`web/components/studio/vibe-coding/`）保持不变
- `core/` 模块完全不动

## 关键接口

### 端口池服务

```python
class SandboxPortPool:
    def allocate(self, session_id: str, count: int = 5) -> list[PortBinding]: ...
    def release(self, session_id: str) -> int: ...
    def reconcile(self, alive_session_ids: set[str]) -> int: ...  # 启动时对账
```

`PortBinding = (host_port: int, container_port: int)`，容器内端口固定从 5000 开始递增。

### Docker 沙盒创建

`_create_container` 的 `run_kwargs` 在 vibe-coding-v2 场景下追加：

```python
"ports": {
    "5000/tcp": host_port_0,
    "5001/tcp": host_port_1,
    ...
}
```

非 vibe-coding-v2 不传，保持现有行为。

### SolutionRenderContext 扩展

```python
@dataclass(frozen=True, slots=True)
class SolutionRenderContext:
    # 已有字段...
    sandbox_ports: tuple[PortMapping, ...] = ()
```

`PortMapping` 在同文件定义。`as_mapping()` 把它放进 `sandbox.ports` 命名空间，模板里用 `{{ sandbox.ports }}`。

### AGENTS.md.j2 模板要点

```jinja
你跑在一个 docker 容器里。bash 工具是 `docker exec` 进容器。

## 可用端口

| 容器内端口 | 宿主端口（用户访问） |
|---|---|
{% for p in sandbox.ports -%}
| {{ p.container_port }} | {{ p.host_port }} |
{% endfor %}

起前端/后端时把它绑到上面任意一个**容器内端口**。

## 后台任务

- 起长进程必须用 background task 工具，禁止 `nohup &` 自己管
- 看进程：`ps -ef`。看端口：`lsof -i :5000-5004`
- 进程异常直接 `kill` 重起，**不要**重启容器（容器没暴露 docker 控制权）

## 生命周期

容器 30 分钟无活动会自动回收，回收后所有进程消失。长任务请告知用户。
```

## 数据流

### 创建会话

1. 前端调 `POST /api/sessions` (solution_id=`vibe-coding-v2`)
2. 路由确保当前用户的沙盒共享端口块已分配。
3. 写入 session metadata（已有机制，存到 sqlite session 表 + workspace 元数据文件）
4. 启动容器：DockerSandboxProvider 读 metadata，构造 `ports` 参数
5. 跑 `init/run.sh` 复制骨架代码
6. 返回 session 详情，包含端口表

### 智能体首次对话

1. ChatOrchestrator 调 PromptBuilder
2. PromptBuilder 读 session metadata 取端口表
3. 构造 SolutionRenderContext 传 `sandbox_ports`
4. Jinja 渲染 AGENTS.md → 注入系统提示
5. 智能体看到端口表，开始干活

### 智能体起服务

1. 智能体调 background task 工具，cmd 例：`cd frontend && npm run dev -- --port 5000 --host 0.0.0.0`
2. background task 在容器内 spawn 进程
3. 用户浏览器打开 `http://localhost:<host_port_0>` 看到前端

### 容器回收

1. `reap_orphans` 检测到容器 30 分钟无心跳
2. 停容器 + 删容器（已有逻辑）
3. **新增**：回调 `pool.release(session_id)`，释放该 session 的所有端口

### 后端重启对账

1. 启动时读端口池表，得到所有 `session_id IS NOT NULL` 的记录
2. 查 docker：这些 session 对应容器是否还在
3. 容器不在 → 释放端口（写 `released_at`）

## 安全考虑

- 端口池范围 `30000-30499` 在 IANA 临时端口区，避开常用服务（80/443/3000/5173 等）
- 容器内端口固定 `5000-5004`，与外部预期端口（80/443/3000/5173）刻意错开，避免智能体误认为是宿主直通
- 容器仍走 `network_mode: bridge`，不开 host 网络
- 不挂 docker.sock，智能体无法操作宿主 docker

## 测试策略

- 端口池单测：分配 / 释放 / 重复分配 / 池耗尽
- 端口池对账单测：启动时 stale 端口释放
- Solution 加载单测：vibe-coding-v2 能被 scan 到，AGENTS.md.j2 能渲染
- 集成测：创建 v2 session → 容器跑起来 → 端口可访问 → 模拟心跳超时 → 容器回收 → 端口归还

## 关联决策对照

| 决策 | 落地位置 |
|---|---|
| D-01 | 新建 `builtin/vibe-coding-v2/`，旧 vibe-coding 文件不动 |
| D-02 | engine.py + DockerSandboxProvider 启用 |
| D-03 | sandbox_port_pool.py + docker.py ports 参数 |
| D-04 | sqlite 表 `sandbox_port_pool` |
| D-05 | prompt_renderer.py + prompt.py |
| D-06 | AGENTS.md.j2 写明用现有工具 |
| D-07 | AGENTS.md.j2 明确禁止 + 不暴露 docker.sock |
| D-08 | init/run.sh + template/ |
| D-09 | docker.py reap_orphans 回调端口释放 |
| D-10 | 不动 run_kwargs 的资源参数 |
| D-11 | solution.yaml id/name |
| D-12 | AGENTS.md.j2 段落 |
