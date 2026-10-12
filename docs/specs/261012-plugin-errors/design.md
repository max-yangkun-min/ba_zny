# 插件调用保留原始错误（#3471）

personal-agent 的 Draft 7 工具定义曾被拒绝，但 agent 只收到统一的临时故障提示，因而反复等待重试。按用户要求，直接返回底层错误，不新增脱敏、错误类型或阶段日志。

- Dispatcher 保留 schema 解析、校验、文件处理和凭据失效登记的具体错误；非法参数仍在 tools/call 前被拒绝。
- HTTP 入口直接把错误写入既有 502 detail 字段，runner 保留该原文。DNS 查询失败保留 resolver 原始原因。
- 插件错误响应采用现有 8 MiB 响应预算，避免原有 4 KiB 截断破坏 JSON；其他查询错误上限不变。
- 保持原有 MCP 工具结果脱敏和鉴权边界，不新增错误脱敏或自动重试。

调用链覆盖 Go HTTP 入口、runner 及共享 Dispatcher。未修改 Python 热路径、SDK 和事件协议；流式与历史使用同一工具错误文本。

验证：相关 sessionmcp、server、runner/tools、runner/serverapi 包的 go test 和 go vet。使用现有测试验证，不新增测试。

本 PR 不做：兼容 Draft 7、自动重试写操作、修复未确定的 preview 网络故障、新增错误分类或凭据处理、修改部署配置。
