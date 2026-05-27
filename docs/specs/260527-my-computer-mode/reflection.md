# 实现反思：我的电脑模式

## 检查范围

- 需求文档：`requirements.md`
- 技术设计：`design.md`
- 已有实现审查：`review-implementation.md`
- 代码差异：`git diff main...HEAD`，当前分支共 14 个 commit（原 10 个实现/审查 commit + 本次 4 个反思修复/记录 commit）

## 结论

检查了 4 个维度：代码质量、架构合理性、Scope reduction、需求覆盖。

发现 5 个问题，已修复 3 个，待决策 2 个。

## 已修复问题

### 1. 新建持久会话后前端本地状态未立即标记 `is_persistent`

- 位置：`web/apps/web/src/pages/HomePage.tsx`
- 影响：持久会话创建成功后，`registerCreatedSession()` 写入本地 store 时缺少 `is_persistent`，会导致跳转后的会话标题标识和侧栏图标依赖后续刷新才出现，不满足需求 3.3 / 7.1 的即时可见性。
- 修复：注册新建 session 时同步写入 `is_persistent: persistentDefault`。
- 提交：`51888e5c fix(ui): 创建后立即标记持久会话`

### 2. 持久模式 deps install memo 没有跨 session 共享

- 位置：`host/src/blade_agent/host/sandbox/docker.py`
- 影响：实现把持久 memo key 改成了 `user-{user_id}`，但 memo set 仍是 provider 实例字段。每个 session 都有新 provider，实际无法跨 session 命中，也让 D-07 的“清 deps_install memo”没有可清对象。
- 修复：新增 module-level `_persistent_deps_installed`，持久模式使用用户维度全局 memo；`reset_user_computer()` 按 user scope 清理并返回 `cleared_memo`；补充共享与 reset 单测。
- 提交：`2050ddda fix(sandbox): 按用户共享持久依赖缓存`

### 3. `tasks.md` 状态与实现不一致

- 位置：`docs/specs/260527-my-computer-mode/tasks.md`
- 影响：T2/T4/T5 已实现但仍显示未完成，会误导后续 scope 检查和上线清单。
- 修复：同步勾选 T2/T4/T5。
- 提交：`becb3bc4 fix(docs): 同步我的电脑任务状态`

## 待决策问题

### 1. reset 与新建持久会话的并发语义尚未显式串行化

- 位置：`host/src/blade_agent/host/sandbox/docker.py`、`host/src/blade_agent/host/engine.py`
- 现状：reset 会先停止 active 持久 session，再按 label/volume 查找并删除容器和 volume。若同一用户几乎同时发起新的持久 session，可能出现 reset 列表扫描后新容器刚创建并挂载 volume，导致 volume remove 返回 InUse，API 以 409 失败。
- 判断：这是保守失败，不会误删其他用户数据，也不会假成功；但从需求 6.3 “确认重置后执行清理并返回成功”的用户预期看，最好补一个 user-level reset/ensure 串行锁。
- 建议：若需要强用户体验，增加 `_persistent_user_locks[user_id]`，`reset_user_computer()` 与 `_ensure_persistent_container()` 都先拿 user lock，再进入 type lock。若接受并发 reset 返回 409，则在前端提示“有新会话正在启动，请稍后重试”。

### 2. 前端核心路径缺少自动化测试

- 位置：`web/apps/web/src/components/home/HomeInput.tsx`、`HomePage.tsx`、`HomeSessionItem.tsx`、`GlobalHeader.tsx`、`SettingsDialog.tsx`
- 现状：需求 1、2、6、7 的 UI 行为主要靠 TypeScript 类型检查和人工验证清单，没有组件测试或 Playwright 覆盖。
- 判断：当前仓库这部分已有测试设施不明显，本次未在 diff 外新增测试框架，符合“只修改 diff 中已有文件”的约束；但回归风险集中在偏好失败降级、tooltip/确认弹窗和 OOM 文案归一化。
- 建议：后续若允许扩展测试范围，补 3 类测试：HomeInput toggle 写偏好失败仍保留内存选择；HomePage 创建请求携带 `is_persistent` 且本地 session 标记正确；Settings reset 409 时展示后端错误详情。

## D-01 ~ D-08 决策核对

| 决策 | 落地情况 | 备注 |
|---|---|---|
| D-01 跨设备偏好走 server `user_preferences` | 已落地 | GET/PUT 专用 key，失败时前端保留内存状态 |
| D-02 session 模式创建时固定 | 已落地 | session schema 持久化 `is_persistent`；chat 页只展示标识，无切换入口 |
| D-03 资源额度 | 已落地 | 临时/持久内存、CPU、pids、storage_opt 分档；driver 不支持时 warning |
| D-04 持久容器 idle stop、不自动 rm | 已落地 | `reap_orphans` 对 persistent 执行 stop；临时仍 remove |
| D-05 user 全局单例 | 已落地 | 容器名和锁 key 均为 user + sandbox_type |
| D-06 HOME named volume | 已落地 | `blade-home-{user_id}` 挂载到 `/root` |
| D-07 reset 清容器、volume、deps memo | 已落地 | 本次补齐 deps memo；并发 reset 语义见待决策 1 |
| D-08 SDK 不暴露 `is_persistent` | 已落地 | SDK createSession 类型不暴露；BA 前端用内部 REST payload |

## 需求覆盖核对

| 需求 | 覆盖情况 | 测试/验证 |
|---|---|---|
| 需求 1 首页 toggle | 实现覆盖 | 缺少前端自动化测试 |
| 需求 2 跨设备偏好 | 实现覆盖 | 后端偏好路由已有测试基础；前端失败降级缺少自动化测试 |
| 需求 3 创建会话绑定模式 | 实现覆盖 | `server/tests/test_session_create_is_persistent.py`；本次修复本地 session 标记 |
| 需求 4 持久容器生命周期 | 实现覆盖 | `host/tests/test_docker_persistent.py` 覆盖命名、复用、租约、reap、reset |
| 需求 5 资源限制/OOM 提示 | 部分自动化覆盖 | 资源限制有 host 单测；OOM 前端归一化缺少自动化测试 |
| 需求 6 重置入口 | 实现覆盖 | server reset 有测试；前端弹窗和错误展示缺少自动化测试 |
| 需求 7 可观测性 | 实现覆盖 | 本地创建标记已修；UI 图标/header 缺少自动化测试 |
| 需求 8 SDK 入口限制 | 实现覆盖 | `review-implementation.md` 已修 SDK 类型暴露问题；server 默认 false 有测试 |

## 验证

- `uv run pytest host/tests/test_docker_persistent.py host/tests/test_sessions_index.py server/tests/test_reset_computer.py server/tests/test_session_create_is_persistent.py`
- `uv run ruff check host/src/blade_agent/host/sandbox/docker.py host/tests/test_docker_persistent.py`
- `cd web && pnpm typecheck`
