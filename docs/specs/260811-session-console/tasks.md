# 实施计划

按"可交付用户价值"拆分，不按架构层拆。每个任务尽量落在 8 个变更文件以内，可独立成 PR。顺序：先能停（最痛），再能看，最后管理员能力。

- [ ] 1. 轻量停止：REST 停止接口 + 收敛共享停止实现
  - 从 `socketio_handlers.chat:stop` 抽出共享函数 `stop_session(session_id, *, caller_user_id, is_admin)`：含 `request_task_session_stop` + `engine.stop` + 置 INTERRUPTED + 广播 `chat:end` + 集群 owner 代理 + 立即返回
  - 让 `chat:stop` 改调该共享函数（断言行为不变）
  - 新增 `POST /api/sessions/{id}/stop`：owner 或 admin，否则 403；not-running 幂等；stale 顺带收敛为 interrupted
  - host 单测 + 停止权限单测 + "两入口同一实现"回归断言
  - _需求：2.1, 2.2, 2.3, 2.4, 2.5, 2.6_

- [ ] 2. 运行态富化：run_state / source 派生 + 控制台列表接口
  - `sessions_helpers.py` 加纯函数 `derive_run_state(info, *, is_live)`（六态映射表）
  - `engine` 暴露 `has_running_chat(session_id)` 读接口（复用 `_has_running_chat`）；能拿到就顺带暴露当前 turns
  - 批量 join `agent_board_session` 派生 `source`（避免 N+1）
  - 新增 `GET /api/sessions/console`：底层复用 `engine.list_sessions`，加 run_state/source 富化、分页、`run_state` 过滤（DB 粗筛 + 内存精筛）
  - host 单测（run_state 全表、stale、source 派生）
  - _需求：1.1, 1.2, 1.3, 1.4, 1.5_

- [ ] 3. 会话控制台页面（普通用户视角，轻量弱网可用）
  - 新增顶层路由 `/sessions` + 懒加载页面组件
  - `agent/api/sessions.ts` 加 `listSessionsConsole` / `stopSession`（走 BladeClient / apiFetch，禁用原生 fetch）
  - react-query 轮询（3–5s，不可见暂停）；精简表：意图/来源标签/运行态徽标/时长/操作
  - 停止按钮：乐观置灰 + 下轮轮询纠正；行内操作按钮遵守 `.hover-row` 或常驻可见
  - 前端只做 badge 展示映射，不重算运行态
  - _需求：1.6, 2.1, 6.1, 6.2, 6.3, 6.4_

- [ ] 4. 管理员跨用户查看
  - `GET /api/sessions/console` 接受 `target_user_id`（含 `all`）：`_require_admin` 放开跨用户；非 admin 传他人 → 403
  - admin 视角响应带 `user_id` + 用户名；非 admin 继续 `is_owner` 脱敏
  - 前端用户筛选下拉（仅 `is_admin` 渲染），"全部用户/指定用户"切换
  - 权限 e2e：非 admin 越权 403；admin 跨用户可见；脱敏校验
  - _需求：3.1, 3.2, 3.3, 3.4_

- [ ] 5. 管理员杀死 + 复活
  - 停止接口放开 admin 跨用户 kill（复用任务 1 的 `is_admin` 分支）；列表展示时长/轮数供人工判断（无自动识别）
  - 新增 `POST /api/sessions/{id}/resume`：live → 409 拒绝重入；board_task 复用看板 `RESUME` 路径（把 recovery_message + `_start_run_background` 抽成可手动触发函数）；普通会话收敛僵尸后注入"从历史继续"重启 loop
  - daemon 绑定会话的停止/复活信号送达对应在线 daemon
  - 前端：admin 视角对 live 显示"杀死"、对 stale/interrupted 显示"复活"
  - 单测（复活重启/重入拒绝/board_task 分支）+ **流式 vs 历史一致性**测试
  - _需求：4.1, 4.2, 4.3, 5.1, 5.2, 5.3, 5.4, 5.5, 5.6_

## 交付顺序说明

任务 1 单独就能解决用户最痛的"找不到、打不断"（配合任务 3 的最小列表也可）。任务 4/5 是管理员增量，可后续 PR。每个任务提交前跑相关 lint/测试与 `gen:types:check`。
