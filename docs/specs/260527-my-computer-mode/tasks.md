# 实施计划：我的电脑模式

按"垂直切片"拆任务：每个任务独立可验证，含前端 + 后端 + 测试。

依赖关系：T1 → T2 → T3 → T4 → T5（前置任务的代码后置任务都会用）。

---

- [x] **T1. Sessions schema + 用户偏好基础设施**
  - **文件**：
    - `host/src/blade_agent/host/sessions/index.py`（schema 加列 + 全部解包 / SELECT / dataclass 同步）
    - `host/tests/test_sessions_index.py`（加 case：is_persistent 字段读写）
    - `server/src/blade_agent/server/routes/users.py` 或 `auth.py`（暴露 `GET/PUT /api/users/me/preferences/sandbox.persistent_default`）
    - `web/apps/web/src/stores/config-store.ts`（加 `persistentDefault` slice + hydrate / setter）
    - 前端 API client 文件（fetch + Arktype schema）
  - **做什么**：把"is_persistent 字段"和"用户偏好读写"两条数据链路打通，不动 sandbox。前端 toggle 还没接入，仅 store + API 就绪
  - **完成标准**：
    - `pytest host/tests/test_sessions_index.py` 通过
    - `curl PUT /api/users/me/preferences/sandbox.persistent_default` 能写读
    - 前端 store hydrate 不报错
  - **关联决策**：D-01, D-02

---

- [x] **T2. DockerSandboxProvider 持久模式核心改造**
  - **文件**：
    - `host/src/blade_agent/host/sandbox/docker.py`（命名 / 挂载 / 资源 / labels / stop / reap / 租约 / 重试）
    - `host/src/blade_agent/host/engine.py` + `_engine_session_create.py`（把 is_persistent 从 SessionRow 传给 provider）
    - `host/tests/test_docker_persistent.py`（新文件，mock docker client 测命名 / labels / volumes / 资源参数 / reap 分流 / 租约）
  - **做什么**：实现 design.md §3 全部内容
    - `_build_container_name` 分支
    - `_ensure_container` 持久分支 + 全局锁 + Conflict 重试 + 租约 acquire
    - `_create_container` named volume 挂载 + 资源限制 + 新 labels
    - `stop()` 持久分支 release lease 不 rm
    - `reap_orphans` 按 active_leases + idle 分流
    - `_storage_quota_supported()` 启动预检 + warning
    - deps_install memo key 持久走 user_id
  - **完成标准**：
    - `pytest host/tests/test_docker_persistent.py` 全过
    - 手工：创建一个持久 session，`docker ps` 看到 `blade-user-{uid}-default` 命名 + label 完整 + volume 挂载
    - 手工：第二个持久 session 复用同一容器（不新建）
  - **关联决策**：D-03, D-04, D-05, D-06；修复 R-01 R-02

---

- [x] **T3. Server 路由：session 创建字段 + 重置 endpoint + SDK 类型签名收窄**
  - **文件**：
    - `server/src/blade_agent/server/routes/sessions.py`（请求体 schema 加 `is_persistent: bool = False`，下传 engine.create_session）
    - `server/src/blade_agent/server/routes/users.py`（新增 `POST /api/users/me/reset-computer` → 调 engine + reset_user_computer）
    - `host/src/blade_agent/host/sandbox/docker.py`（module-level `reset_user_computer` 函数，按 design §3.9）
    - **SDK 收窄**：`web/packages/agent-kit/` 的 `createSession` TS 类型签名**不暴露** `is_persistent` 字段；Python SDK（如有独立包）同理
    - `server/tests/test_reset_computer.py`（重置 endpoint 行为：容器清理 + volume 清理 + 失败 409）
    - `server/tests/test_session_create_is_persistent.py`（请求体携带 / 不携带 is_persistent 两种情况）
  - **做什么**：把 session 创建链路 + 重置接口打通；SDK 通过类型签名层面禁用持久参数（不在服务端做来源判定）
  - **完成标准**：
    - 单测全过
    - 手工：POST /api/sessions `{is_persistent: true}` → 创建持久容器
    - 手工：POST /api/sessions 不带字段 → 创建临时容器
    - 手工：SDK 包内 `createSession` 类型签名中确实没有 `is_persistent`
    - 手工：POST reset-computer → 容器 + volume 都清掉，再开新会话从干净起
  - **关联决策**：D-07, D-08；修复 R-04

---

- [x] **T4. 前端 toggle + tooltip + 创建 session 携带 is_persistent**
  - **文件**：
    - `web/apps/web/src/components/home/HomeInput.tsx`（toggle 按钮 + tooltip + 样式）
    - `web/apps/web/src/stores/config-store.ts`（toggle onClick 调 setter）
    - 发送消息 / 创建 session 的调用链（找到 `createSession` API 调用点，传 `isPersistent`）
    - 复用现有 Tooltip 组件（参考 HomeInput 内 ❓ 按钮实现）
  - **做什么**：实现需求 1 + 需求 2 + 需求 3 验收标准 1-2
  - **完成标准**：
    - 浏览器打开首页，看到"我的电脑"toggle 默认未选中
    - 点击切换高亮、写偏好到后端
    - hover 显示 Tooltip 文案（与 requirements 文案规范一致）
    - 发消息时网络面板看到 is_persistent 字段
    - 刷新页面 / 换浏览器登录偏好保持
  - **关联决策**：D-01；满足需求 1, 2, 3.1, 3.2

---

- [x] **T5. 前端：侧边栏图标 + 会话内标识 + 重置入口 + OOM 错误处理**
  - **文件**：
    - 侧边栏 session 列表组件（编码时定位，渲染电脑图标 + tooltip）
    - chat header 组件（持久会话显示 chip 标识）
    - 设置 / 个人中心新增"重置我的电脑"入口 + 确认弹窗（用现有 Dialog）
    - 错误处理路径（识别后端 OOM 错误码并展示明确提示）
    - session 列表 API client schema（确保 `is_persistent` 字段返回前端）
  - **做什么**：实现需求 5.5, 6, 7
  - **完成标准**：
    - 持久 session 在左侧列表带电脑图标，hover 有 tooltip
    - 临时 session 列表无图标（保持现状）
    - chat header 区域有"我的电脑"标识
    - 重置确认弹窗文案与 requirements 一致；确认后调 reset-computer
    - 触发 OOM（手工压测）时前端展示明确提示
  - **关联决策**：D-07；满足需求 5.5, 6, 7

---

## 上线检查清单（最后一个任务完成后做）

- [ ] #797 reap_orphans bug 已修复（前置依赖）
- [ ] 一台 bladeai 服务器先清理掉 §7 监控覆盖
- [ ] storage_opt 在 overlayfs driver 下的实际行为已实测
- [ ] 端到端手工测试 design.md §8.5 9 条全部跑过
- [ ] requirements / design / tasks / review / reflection 文档同步实际实现
