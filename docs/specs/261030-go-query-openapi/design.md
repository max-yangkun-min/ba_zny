# Go 查询接口的公开 OpenAPI（#3292）

Go 已拥有会话列表、详情、messages、turns、history、turn-index、turn-commands 和全局搜索。删除 Python 查询实现后，这八类 GET 同时从 FastAPI 生成的 OpenAPI 消失，调用接口仍工作，客户端发现和文档却缺失。

沿用 go_schema 的 fail-closed 占位机制：七个会话 GET 放既有 sessions router，搜索另用无会话前缀的 router，在现有 app 挂载点一起注册。所有占位依赖现有用户鉴权并直接返回 404，不查询存储，不恢复 Python 业务，不增加 Go→Python 调用或事件循环 IO。

参数和响应声明对照 `ba/internal/server/session_handlers.go`、`history_handlers.go`、`turn_index.go`、`search_handler.go`，投影字段对照 `ba/internal/host/projections/types.go`。原始 messages 是多种持久记录和注释，保留开放对象；自由内容、配置元数据和多态工具结果同样保留 JSON。列表的可选 match、截断标记、详情的额外字段与搜索文件字段按实际输出区分；turns 默认 40、范围 1–100，全局搜索默认 50、范围 1–100。

扩展既有 OpenAPI 回归：检查八类 GET、参数与响应，直接请求占位返回 404，现有 Go 查询响应金样本经声明验证后无字段丢失。SDK 的 gen:types:check 继续验证 Socket 契约未漂移。本次仅恢复已存在接口的文档，不改变运行时响应、鉴权、SDK 版本规则或部署路由；不生成第二份查询实现。
