## 问题与结果

lazy 会话 MCP 的 plugin_catalog 只列来源，模型在 inspect 前不知道工具名。将名称按来源直接聚合进已有 contributor；lazy schema 仍不进入模型工具列表。

## 设计与边界

在 Go Store.List 的 session 来源条目增加 tools 名称数组，读取已发现 catalog。与 eager 投影共用 include_tools、agent 可见性、disable_tools_json 和撤销筛选；名称稳定排序。根运行和子智能体复用现有 pluginAtom，名称刷新自然更新 Context version。不增加 contributor、网络发现、环境变量或旧 lazy 三件套。本项不改商店插件的动态发现，不处理工具名携带凭据的假设场景。

Related to #3202

## 验收证据要求

离线 Go HTTP 集成测试验证 lazy 主/子 Context 含名称、function list 仍仅有通用入口；过滤/撤销和目录刷新反映到下一轮。相关 Go package 测试和 vet 通过。实际 preview 部署不在本项范围内。

## 本地验证

`go test` 与 `go vet` 的 sessionmcp、server、runner/serverapi 三个 package 通过。复用已有 HTTP 集成用例验证 lazy 主/子 Context 有工具名、function list 仅3个通用工具；覆盖目录刷新改变 Context version、禁用和撤销后名称过滤。Store 现有用例覆盖 include_tools。没有新增测试文件。关联 #3479；#3202 的其他验收仍保持开放。
