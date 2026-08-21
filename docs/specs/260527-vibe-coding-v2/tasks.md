# 实施计划

> 本文的提示词组装描述已被 [Prompt / Context Assembly](../260817-prompt-context-assembly/) 取代：Solution `AGENTS.md.j2` 正文和动态运行环境现在进入 sourced User Context，不再拼入 system prompt。本文其余产品与部署决策保留为历史记录。

按"基础设施 → 业务装配"两个垂直切片拆分。

- [x] 1. 端口池基础设施 + Sandbox 接入
  - **文件**：
    - `server/src/blade_agent/services/sandbox_port_pool.py`（新建）
    - `host/src/blade_agent/host/sandbox/docker.py`（修改 `_create_container` 接受 `port_bindings` 参数；`reap_orphans` 回收后调用端口池释放）
    - `server/src/blade_agent/server/app.py`（启动时初始化端口池表 + 对账孤立端口）
    - `tests/test_sandbox_port_pool.py`（新建：分配/释放/对账/池耗尽用例）
  - **做什么**：实现 sqlite 端口池表 + 分配/释放/对账三个接口；让 `DockerSandboxProvider` 支持 publish 端口段；让 `reap_orphans` 释放端口
  - **完成标准**：
    - 单测全过（`uv run pytest tests/test_sandbox_port_pool.py`）
    - `uv run ruff check` 通过
    - 后端能启动且端口池表自动初始化 500 行
  - **关联决策**：D-03, D-04, D-09

- [x] 2. vibe-coding-v2 Solution + 提示词注入 + 前端展示
  - **文件**：
    - `host/src/blade_agent/host/solutions/builtin/vibe-coding-v2/solution.yaml`（新建）
    - `host/src/blade_agent/host/solutions/builtin/vibe-coding-v2/roles/default/role.yaml`（新建）
    - `host/src/blade_agent/host/solutions/builtin/vibe-coding-v2/roles/default/AGENTS.md.j2`（新建）
    - `host/src/blade_agent/host/solutions/builtin/vibe-coding-v2/roles/default/init/run.sh`（新建，复制骨架代码）
    - `host/src/blade_agent/host/solutions/builtin/vibe-coding-v2/template/frontend/`（vite + react 骨架）
    - `host/src/blade_agent/host/solutions/builtin/vibe-coding-v2/template/backend/`（fastapi 骨架）
    - `host/src/blade_agent/host/solutions/prompt_renderer.py`（扩展 `SolutionRenderContext` 加 `sandbox_ports`）
    - `host/src/blade_agent/host/orchestrator/prompt.py`（构造 context 时传入端口表）
    - `host/src/blade_agent/host/engine.py`（vibe-coding-v2 场景下走端口绑定路径）
    - `server/src/blade_agent/server/routes/sessions.py`（创建 session 时分配端口；删除时释放）
    - `web/apps/web/src/components/studio/vibe-coding-v2/AccessUrlPanel.tsx`（新建）
    - `web/apps/web/src/App.tsx`（或对应路由文件）（挂载 AccessUrlPanel）
  - **做什么**：把 Solution 包做出来，把端口表通过 Jinja 注入到智能体提示词，让前端显示访问 URL
  - **完成标准**：
    - 通过前端创建一个 vibe-coding-v2 session 能正常启动
    - 容器内能看到骨架代码
    - 智能体首条系统提示包含端口表
    - 智能体能用 background task 起 npm dev，用户浏览器能用宿主 URL 打开
    - 30 分钟心跳超时（或手动 reap_orphans）后端口归还
    - `uv run pytest` 通过；`cd web && pnpm typecheck && pnpm lint` 通过
  - **关联决策**：D-01, D-02, D-05, D-06, D-07, D-08, D-11, D-12

## 验证命令汇总

```bash
# 后端
uv run ruff check core/src/ host/src/ server/src/ tests/
uv run pytest tests/test_sandbox_port_pool.py
uv run pytest

# 前端
cd web && pnpm typecheck
cd web && pnpm lint

# 端到端（手工）
# 1. 启动后端：uv run uvicorn blade_agent.server.app:create_app --factory --port 8020
# 2. 启动前端：cd web && pnpm dev
# 3. 浏览器访问 http://localhost:5927，创建 vibe-coding-v2 session
# 4. 让智能体 npm run dev，检查宿主端口可访问
# 5. 关闭 session 后 docker ps 看容器是否回收
```
