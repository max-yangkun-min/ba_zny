# 设计

基线 bb39efc29，独立 worktree 分支 feat/platform-lazy-tools。

Go runner 注册两个常驻函数 platform_inspect / platform_run，静态目录通过标准 Context atom 按 diff 提供能力域和工具名称；inspect 才返回完整 schema。平台来源独立于商店插件，不新增 MCP 服务、安装记录或连接器。

Go 工具目录是参数及支持操作的唯一来源。调用前验证结构化参数；API 操作复用现有路由及鉴权，runner 通过已有签名内部通道将运行凭据传给 Go 网关。网关只允许本期固定 API 操作，核对会话 owner 和 bearer 身份，再走同一公共路由及资源 ACL。目标地址和 HTTP 方法不由模型自由填写。调用有超时和结果预算，不自动重试写操作，凭据不进入模型或持久历史。

领域所有权：历史列表/搜索/投影、历史文件目录及主题资产列表复用 Go；memory、看板完整写入、room、ports 分配和 project 仍调用现有 Python 领域 API。这些领域尚未整体迁移，此期不复制业务存储。新 schema、目录、参数编排、分发和 UI 都由 Go 实现。Python 无新增热路径代码，每次操作沿用原有 API；看板隐式定位最多增加现有 task-container 查询，与 CLI 相同。

UI 在 runner Go 内读取工作区 HTML 或生成 URL 展示载荷，沿用 _meta.ui -> tool_ui 的统一投影。URL preview 保留 preview-url 登记。项目创建调用已有 from-session，复用现有持久 workspace_change，再刷新 runner 工作区；不重复追加该事实。

覆盖：REST 领域路由、Socket.IO 工具结果、root/child、冻结集合、续跑/压缩、内置 Web/扩展/嵌入 SDK 的共享 tool_ui，及所有内置 Skill/角色提示中的旧命令。命令型后台执行仍由 BgBash 拥有。

验证：离线集成贯穿真实 Go 工具注册、inspect、run、签名 HTTP 网关与路由，断言 runner 没有执行 CLI 命令；重点覆盖权限/参数拒绝、空看板读取、写入失败、工作区切换及 UI 历史一致性。相关 Go test/vet、Python 提示词测试、Skill 完整 Read 字符预算和旧命令扫描。部署验证未执行，不宣称已线上验收。

## 验证证据

- `cd ba && go test ./...` 全模块通过；最新 root/child runtime 接线继续复测相关包。
- `cd ba && go vet ./...` 全模块通过；最终复测 serverapi、tools、server、projections 通过。
- 最新运行环境接线后的 `go test ./internal/runner/loop ./internal/runner/tools ./internal/runner/serverapi ./internal/server` 通过；后台任务/提示/协同/主题测试 110 passed。
- Python 提示词/协同/主题/应用模板测试 91 passed；看板任务、端口及 sessions 路由测试 126 passed。
- `ruff check` 修改的 Python 文件通过；`pyright core/src/ server/src/` 零错误。
- pytest collection/baseline 校验通过：7287 个并行测试和 1 个串行例外，六个分片无重复或遗漏；未新增 Python 测试或手改耗时基线。
- UI 新增真实 Engine 验证原生调用准入、Python 不可用时展示、持久 tool_ui、重连与 REST 同一结果；Go HTTP 验证真实 owner-scoped 历史列表且执行环境没有 Docker endpoint。
- Skill 扫描只剩本期外文件传输命令；部署 Skill 的构建输入细节移入 references，编号完整 Read 含 footer 余量低于 20000 字符。

限制：未部署或发版；领域写入复用现有 API，本期没有整体重写 Python 领域服务。历史文件搜索单次扫描最多 200 个目录，超限标记 truncated；历史会话查询单次最多 200 项。内部 API 结果上限 2 MiB，超限明确要求缩小查询；内联 HTML 200 KiB，文件 preview 不限此大小。

31 个按需工具分布在 9 个能力域，每轮只新增两个固定函数。catalog/inspect 参数验证使用现有 google/jsonschema-go，静态 schema 在初始化时 Resolve，调用时 Validate；未增加依赖。沙盒入口和目录与 daemon 隔离，child 从父 spec 的 runtime_type 继承准入，无新增查询。

提交钩子通过：修改的 4 个 Python 模块成功编译为原生扩展。实现 commit：18ef32cac；Skill/提示同步 commit：fed9e81c3。

端口领域证据：`sessions.py::_sandbox_listeners` 执行运行环境监听探测；`ports.acquire/list/release` 保留该探测，不能把未知监听当成空闲。URL preview 登记亦复用现有端口校验，后台停止保留进程身份探测与信号发送。这里消除的是 runner 为调用 CLI 而准备沙盒，不取消领域能力确需的运行环境操作。
