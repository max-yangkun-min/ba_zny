# 实施计划 — Vibe Coding V2 应用发布能力

> 配套：[requirements.md](./requirements.md) · [design.md](./design.md) · [review.md](./review.md)
> 垂直切片，逐任务由 Codex 编码，每任务验证后原子 commit。依赖顺序：1 → 2 → 3；4、5 在 2 之后可并行。

- [x] 1. host 层部署容器编排（DeployManager）
  - 新增 `host/deploy/manager.py`：`deploy`(蓝绿替换) / `undeploy` / `list_deploys` / `get_deploy` / `read_os_app_id` / `list_all_os_app_ids`
  - 端口分配：25001–27000，扫描 `blade.deploy=true` label 候选 + `socket.bind` 真实探测 + docker 绑定失败重试，进程内锁，重发复用旧端口
  - label 约定（`blade.deploy` / `blade.app.*`），容器状态模型（running/restarting/exited）
  - 从 `host/sandbox/docker.py` 抽出可复用 container spec（user/HOME/env/extra_hosts/working_dir），部署容器与沙盒一致
  - 单元测试：端口分配（复用/避让/并发/重试）、蓝绿替换失败保留旧、label 读写
  - _需求：2,5,6,7_ _关联决策：D-03,D-04,D-05,D-06_ _审查：R1,R2,R3,R11,R13_

- [x] 2. server 发布服务 + REST 路由 + 会话注入
  - 新增 `services/app_publish.py`：清单解析校验、`snapshot_workspace`(真实拷贝+排除规则含 `.home`)、`publish`/`unpublish`/`list_apps`、`os_app_id` 生成规则
  - 新增 `routes/published_apps.py`（POST/GET/GET{id}/DELETE），`app.py` 注册
  - `deps.py` 注入 `BLADE_SESSION_ID` 到沙盒环境，置于 `BLADE_*` 最终覆盖层
  - 此阶段 Blade OS 视为未配置（`is_configured()` 返回 false），发布只起容器、`os_registered=false`
  - 测试：清单校验、快照排除、归属校验、os_app_id 边界
  - _需求：1,2,4,6,7_ _关联决策：D-02,D-04,D-05,D-08_ _审查：R8,R9,R12_

- [ ] 3. CLI 发布命令
  - 新增 `cli/internal/cmd/deploy.go`：`blade deploy` / `deploy status` / `undeploy`，从 `BLADE_SESSION_ID` 自动取会话，`root.go` 注册
  - 复用现有 `client` 鉴权与错误码映射；成功打印访问地址
  - 测试：命令解析、`BLADE_SESSION_ID` 缺失报错、错误码
  - 端到端验证：沙盒内 `blade deploy` → 起容器 → host_port 可访问 → `undeploy` 清理
  - _需求：1_ _关联决策：D-02_

- [x] 4. Blade OS 图标集成 + 对账（含 blade-os 仓库小改）
  - blade-os（独立仓库，单独 worktree + PR）：`deps.py` 新增 `get_service_or_user`（Bearer 命中放行/不命中 401 不回退/无 header 走 user+CSRF），install/delete/registry 套用
  - blade-agent：`services/blade_os_client.py`（install/delete/list，三态错误处理），`app_publish` 集成 install/delete，`reconcile()`（宽限期 + 加锁），后台任务挂载
  - 测试：服务 token 命中/不命中/无 header；三态降级；对账孤儿识别 + 宽限期不误删
  - _需求：3,5,8_ _关联决策：D-07,D-09,D-10_ _审查：R6,R7,R10,R14_

- [x] 5. web「我发布的应用」页面
  - 新增 `pages/PublishedAppsPage.tsx`、`resources/published-apps.ts`、`schemas/published-apps.ts`
  - `App.tsx` 加 `/apps` 路由，`HomeSidebar` 加入口
  - 列表（名称/访问链接/上线时间/状态文案）、下线（确认弹窗）、按当前用户隔离
  - 遵循 React 约定（useQuery / useMemo / Zustand 原子 selector）
  - _需求：4,8_ _关联决策：D-08,D-09_ _审查：R11,R15_

## 备注

- 提示词（V2 `AGENTS.md.j2` 教智能体写清单+发布）**不在本批次**，完成后单独征求用户许可。
- 每个 Python 文件 < 1500 行（CI 强制），超出按 design §6.1 拆分。
- blade-os 改动走独立仓库的 worktree + PR，不与本仓库 PR 混。
