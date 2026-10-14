# 验证记录

## 覆盖与结果

- `ba/internal/host/lazytools/catalog_test.go`：平台、插件、会话同名工具的来源身份与 `/`、`%`、中文名称编解码；错误标识拒绝；256 个长说明工具的目录不超过 8000 Unicode 字符，截断提示明确，已显示的工具标识完整。
- `ba/internal/runner/tools/lazy_test.go`：单工具完整 schema、未知工具错误、平台 files 拒绝；插件与会话来源精确分发，files、evidence、附件、presentation、UI/workspace metadata 和错误结果保留，不重复业务调用。
- `ba/internal/runner/serverapi/plugins_test.go`：主/子共用三个模型入口、新冻结定义只记录统一入口、目录不泄露 schema、状态变化刷新摘要。daemon 仍有插件入口，目录不加入平台域。
- `ba/internal/server/session_eager_test.go`：实际 HTTP MCP 与模拟模型请求中保留 PA eager 工具，主/worker include_tools、生效后的停用工具拒绝 inspect/run、lazy 目录、优先工具和溢出目录、凭据隐藏。
- `ba/internal/server/platform_api_test.go`：统一入口复用真实 Go 历史查询，凭据/所有权/内部端点边界仍拒绝无权调用。
- `ba/internal/runner/tools/platform_test.go`、`html_render_engine_test.go`：九个平台域的已有业务请求语义及 HTML 实时/历史投影不变。
- `ba/internal/host/projections/evidence_test.go`：旧 plugin_run 与新 lazy_tool_run 的 evidence 流式、历史、回放一致。

已通过：上述六个包的全量 `go test` 与 `go vet`；`internal/runner/loop` 全量测试（冻结、续跑、压缩与子会话）；CLI 的 EliteDesign/RootHelp/MCPUsesRoot 定向测试；Python Ruff 和两个提示词测试文件（36 项）；Web 连接提示文件 Biome lint；修改的内置 Skill 按实际行号前缀计数均小于 20000 字符。

CLI 全量测试在本机 macOS 的 PocketBase Linux 进程/锁定用例失败，相关逻辑未改动；定向 CLI 验证已通过。PA 修改仅工具描述和两个角色模板，未修改业务执行逻辑。

连接提示断言同步新入口；SDK evidence 测试同时覆盖新/旧名称，Web 与 agent-client 测试通过。lazy_catalog 回归使用事件和取消验证故障来源不阻塞健康/缓存来源、传输清理不阻塞返回；同时验证成功/失败发现结果复用、超时清理未结束时不重新发现、显式刷新、跨身份隔离与登录状态变化；Go race 检查通过。用户确认首次发现预算为 30 秒，普通上下文复用现有连接池缓存，前端通过 SDK 共享局部 loading 反馈，不新增事件状态机。相关前端 98 项消息列表/滚动回归通过，整个 workspace typecheck 与相关 lint 通过。提交钩子的原生扩展编译与整个前端 workspace typecheck 已通过。

## 消费链核查

统一入口只改变模型工具名与参数，不改变公开 REST/Socket 结果契约。agent-client 的 agent-session/state 按 evidence 与 tool_ui 通用字段投影；agent-react 的 ToolCallBlock、ToolUiCard 和 citations 共用结果渲染；内置 Web、扩展侧栏与嵌入式组件消费共享 SDK。PA 主/worker 及 send_user_message 工具描述均改用完整标识。Python 仅字符串修改，无新增同步 IO、计算或串行等待。

旧冻结入口未新增执行别名；旧历史保留显示映射和证据投影。持续中的旧冻结执行不会通过本 PR 自动迁移，不重建或删除会话。

没有执行真实生产模型、真实商店插件登录/文件传输或部署验收。HTTP MCP、模拟模型、领域执行器和投影回归通过不代表真实模型选择效果已验收。CI/review 结果以 PR 为准。
