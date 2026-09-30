# 主题协作验证记录

基线：`10ca1a104b24ba064aa90439664a5ae56705679a`。实现提交见同 PR 的提交记录。以下区分专项自动化、真实数据库与尚未验证的产品环境。

## 已通过

- Python 主题/上下文/fork/runner/history/socket/Python SDK 组合测试：216 passed。
- Python 成员、任务、REST、工作目录与启动流程专项回归：66 passed；包含 SQLite 四进程 owner 回填和任务编号、同组织邀请、只读/非成员授权、移除脱钩、启动成功/失败/断连不取消。
- 真实 PostgreSQL 17：从旧 Alembic head 插入旧主题，再四个独立 Python worker 并发升级并创建20个唯一任务；owner仅回填一次，移除会话/删除级联通过。
- 真实 PostgreSQL 17：Go 资产 CRUD/权限测试通过。
- Go ba 全包测试通过；CLI cmd/client 包含新 ls/get/put 测试通过；受影响 Go 包 vet 和 Windows workspace helper 交叉编译通过。
- TypeScript 全工作区 typecheck 通过；Python core/server pyright 0 errors；Ruff 全范围通过。
- 前端各包完整测试合计 2340 passed、21 skipped（应用修复后完整重跑）；主题/成员/任务/资产组件与 SDK 专项测试通过，包含 viewer 限制、503 重试、离开负责人、任务启动失败、预览覆盖/迟到响应、自己的会话引用和账号切换、消息失败保留药丸及下一条清除。
- pnpm build 通过；产物总体积 35.1MB（40MB 门槛），首屏静态闭包3.98MB，体积/首屏依赖门禁通过。
- 公开 API 报告和 README 同步，api:check 通过；Socket 类型已重新生成。
- 独立代码复核修复：主题删除与协作者会话脱钩同事务提交，成功后才清理资产目录；清理失败保留不可访问的残留并记录人工清理路径；下载命令添加 `--`；Go 压缩后的 Context 查询使用同轮冻结引用；删除接口返回值与 SDK 对齐。
- 删除生命周期回归：所有者会话/远程电脑清理失败不提前解除协作者关联；真实 SQLite 与 PostgreSQL 立即/延迟外键分别验证 DELETE/COMMIT 失败后关联和资产元数据回滚，SQLite REST 同时验证私有历史、草稿和共享文件保留；提交后部分目录清理失败记录残留路径。真实 PostgreSQL 专项 3 passed，主题路由最终回归 15 passed。
- 补齐已生成的生产 nginx 路由，7 条资产入口均路由到 Go；部署配置测试 29 passed、17 skipped。
- 原生扩展检查：23 个受保护 Python 模块成功编译（GCC）。

## 首轮 CI 修复

首轮 GitHub Actions（run `36700966985`）暴露三项集成兼容问题，已补充回归：

- SQLite 旧 `chat_projects` 数据库在 Store 先于 SessionIndex 初始化时，先规范旧表再在同一写事务中执行 owner 一次性回填；保留原有五主题分类断言，并新增两种构造顺序及移除旧 creator 后重启不恢复权限的测试。44 项专项测试及真实 PostgreSQL 四 worker 回归通过。
- Go/Python turn projection 对齐 `topic_asset_refs` 的缺省/null/空数组语义；覆盖历史全量、分页与定位窗口，assistant 消息不接受该字段。两条原 CI 跨语言回归和 Go 投影/服务/runner 测试通过。
- React 18 SDK 兼容测试统一共享 UI 的 Radix/lucide peer 实例，DialogOverlay 显式 forwardRef；真实 React 18.3.1 与 React 19.2.4 各 795 passed、21 existing skips，四个受影响工作区类型检查通过。主工作区依赖和锁文件未改。

随后 main #3217 新增旧 runner 协议样例往返检查，合并测试发现 ChatInput 会为未传入的新字段生成默认 null/[]。已精确复现原测试，限定序列化只省略未声明的两个 topic 字段，保留显式空数组、null note 与冻结内容，不改旧 fixture 或其它字段语义。原 CI 样例与新增序列化/运行时回归 56 passed，Ruff/Pyright 通过。

远程 CI 重跑结果以 PR checks 为准；以上为提交前本地修复验证，不替代下列真实产品验收缺口。

## 关键复现命令

```bash
uv run --no-sync pytest -q -n 0 --timeout=30 \
  host/tests/test_topic_asset_context.py tests/test_topic_asset_runner.py \
  host/tests/test_context_load_run.py host/tests/test_builtin_prompt_contexts.py \
  host/tests/test_prompt_assembly.py tests/test_internal_runner.py \
  tests/test_fork_prompt_cwd.py tests/test_server_socketio_projection.py \
  host/tests/test_context_projection.py host/tests/test_context_recall_migration.py \
  agent-kit-python/tests/test_topic_asset_refs.py tests/test_server_socketio_handlers.py

# 独立临时 PostgreSQL 数据库 URL；不要指向生产库
TOPIC_TEST_POSTGRES_URL=postgresql://... uv run --no-sync pytest -q \
  host/tests/test_topic_postgres.py --run-e2e --run-process --timeout=90

(cd ba && GOWORK=off go test ./...)
(cd builtin/clis/blade-cli && GOWORK=off go test ./internal/cmd ./internal/client)
(cd web && pnpm typecheck && pnpm api:check && pnpm build && pnpm dist:check)
```

## 同步主分支 Runtime 抽取

为解决主分支 `32afc0aa173781743997fff5d5a962485073840c` 的合并冲突，沿用其唯一 `runner_dispatch.ChatInput` 与 `RuntimeQueryServices`，把 topic 字段、presence 序列化及 Context 加载/冻结/清除迁入新结构；没有恢复旧的重复 StartRun 分发。

- 协议/dispatch/internal/topic/Context/AskUser/fork 首轮 93 passed；扩展 engine/投影/socket/SDK 210 passed（2 个 process 例随后实跑，process 文件 5 passed）；增加独立 Runtime 查询与 StartRun 三类载荷回归后核心子集 72 passed。
- Go runner/server/projections 相关全包、vet 通过；新增 handoff 各阶段冻结引用及 presence 不复活已清空选择的测试。
- 只读独立复核确认鉴权、子任务继承、同轮冻结和下一消息不继承未丢失。

## 文本预览读取预算回归

针对 PR 评审指出的“先全量下载再截取”问题，文本预览改为独立 Range 请求（前 1MiB）并对响应流设硬保留上限，达到预算取消；完整下载仅在用户点击时另行请求，媒体预览保持原行为。

- SDK 7 项及预览组件 8 项通过，覆盖 200/206、忽略 Range、100MiB 生产流只消费预算并取消、超大单 chunk、空正文、Abort 和完整下载。
- Go 实际 handler + SQLite + 文件存储的 7 个子场景通过：206/Content-Range、完整 GET/attachment、空文件 Range 的真实 200 行为、越界 416、成员与 agent 会话鉴权。受影响 Go server/topicassets 包与 vet 通过。
- 前端 client/app 类型检查、Biome、公开 API 检查及代码复核通过。以上 handler 集成测试不替代完整产品服务的真实三账号/沙盒验收。

## 其余 PR 评审回归

- 未知 ZIP/DOCX/BIN 格式打开详情时不再自动请求正文，只有点击下载才读取；what-if/replay 与普通用户消息复用同一份资产引用药丸。修改前分别复现 3 项及 2 项失败，修复后前端针对测试 23 passed，React 18 兼容测试 13 passed，类型检查及 Biome 通过，无新增 API 或状态机。
- 删除生命周期按一个事务边界收口：协作者脱钩、主题和级联元数据删除共同提交，提交成功后才清理目录。通过真实 SQLite/PostgreSQL 的 DELETE/COMMIT 失败测试确认主题与资产不被提前破坏；提交后磁盘清理失败仅留不可访问残留并明确记录日志，不引入暂存目录、恢复扫描或新状态列。独立复核通过。

## 当前验证限制

- 已安装并运行官方 Docker 29.8.1/rootlesskit 3.1.0 二进制，实际 rootless daemon 启动仍被缺少 newuidmap/newgidmap 阻塞；云桌面有 subordinate UID/GID 配置且 user/mount/network namespace 探测通过，但没有 sudo，不能由普通用户补齐所需系统包。官方 check 另提示 iptables/nf_tables 先决条件。没有更改安全设置或将此记为真实容器通过。CLI 全包中已有 daemon Unix socket 权限用例亦不能在本地算通过。
- Python 默认全量回归包含会尝试访问外网的用例，初次执行被环境安全检查中止。改用阻止非 loopback DNS/连接的临时测试守卫后，发现两条已有 Docker provider 测试需要 Unix socket；它们在未改的基线 worktree 复现相同失败。一次并发 worker 崩溃所报的 Dockerfile 解析用例在当前分支与基线单独运行均通过。已核查被拦截的 direct.example 配置测试使用固定假密钥和 mock，3 条定向测试通过。默认全量仍未完成，不能宣称全量绿色；不修改产品源码来跳过失败。
- 实际云端浏览器打开临时本地 UI 预览被 `net::ERR_BLOCKED_BY_CLIENT` 阻止，未绕过。已有组件交互测试不等于完整浏览器视觉验收。
- 2026-09-30 已取得用户提供的原型 PNG 并查看真实像素，按用户要求只核对内容与布局，继续使用项目现有 UI 风格。已调整未完成任务计数、右侧状态、对话新建入口顺序及介绍操作行，11 项相关测试、Biome 与应用类型检查通过；不以缺少原 HTML 阻塞布局核对，也不声明逐像素复刻。
- 已准备隔离的三同组织账号与一外组织账号、真实 HTTP/SDK 验收脚本，并安装原生 Redis 8.0.2、编译实际 Go gateway/runner。云桌面实际启动 Python 服务时，被正式 lifespan 的 Docker preflight 拒绝，业务 HTTP 检查尚未运行；没有设 GITHUB_ACTIONS 或 mock preflight 绕过。故完整真实三账号、真实沙盒与该服务上的页面验收仍未完成；身份/权限与启动的自动化测试不能代替真实部署验证。

这些缺口必须保留在 PR 描述中，不能仅凭编译/单测通过关闭 BIG 的整体交付验收。
