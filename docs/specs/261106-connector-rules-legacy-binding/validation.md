# 老飞书绑定规则目录修复（#4330）

基线：main dda3eb84ba0833ac4b40f13843f1299206587772。#4286新增规则路由目录后，已连接但无operation_routes的旧绑定仍只有operation_capabilities；共用managedConnectorRules读取后报错，导致工具发现/准入失败。

最小修复：仅已有connection_id且规则目录为空时，沿现有Broker.View读取并持久保存SW公开目录，再读回规则。目录完整时仍只读本地；上游错误正常返回，空目录仍明确报错。不新增授权、配置、规则或能力选择，不修改SW语义。

回归使用真实SQLite加密配置存储及受控SW/MCP HTTP服务：完成现有连接后删除operation_routes，保留operation_capabilities及能力选择，直接经Store.Admit进入共用规则入口。修复前失败于“使用规则目录暂不可用，请在飞书连接设置中刷新”；修复后首次补齐并持久保存，第二次不再请求SW，选择/启用状态未改。原测试继续验证工具发现、原生错误保留绑定、off规则阻止普通/code-mode调用、能力限制、伪造connection_id及跨用户拒绝。

命令与结果：

- `/opt/homebrew/bin/go test ./internal/server -run '^TestManagedFeishuLoadsSWOperationSchemasAndPreservesBindingOnNativeErrors$' -count=1`：先失败再通过。
- `/opt/homebrew/bin/go build ./cmd/ba ./cmd/runner`：通过。
- `/opt/homebrew/bin/go test ./internal/server ./internal/host/managedconnectors ./internal/host/feishu ./internal/host/sessionmcp -skip '^TestRootPreviewOccupiedPortAndUnauthenticatedAccess$' -count=1`：通过；唯一排除为用户已确认的基线端口用例，不另行排查。
- `/opt/homebrew/bin/go test ./internal/db -count=1`：独立通过。

原始日志：/private/tmp/feishu-ack-20261106/legacy-{rules-red,rules-green,build,packages,db}.log。未涉及Python、SDK、PA/前端源码及数据库schema。不以此受控回归宣称真实78模型/runner/PA持久时间线整体验收通过。受影响#4132 I3；I1/I2/I4/I5的协议和消费实现未改。PA、内置Web、扩展及嵌入SDK沿用同一服务端规则/工具路由，无新增宿主分支。78部署记录待小PR合并回流后追加。
