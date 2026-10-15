# Go 静态检查告警清理（#3609）

## 范围与方案

恢复既有 staticcheck v0.8.1 / deadcode v0.51.0 检查，不改工具版本、告警等级或 CI 选择规则。

- 通过仓库引用确认后删除三个无调用的私有辅助函数；结构转换和路由布尔返回按静态检查建议简化。原命令进一步检出七个在全部受检平台与 build tags 下不可达的内部方法，一并删除；不触及队列/历史的在用实现、表结构或迁移。执行器 workspace context 已无读取者，同时删除空转的 context 写入链路。
- tar.Reader.Next 已将旧式普通文件标志归一为 TypeReg，因此删除解包分支里不可达的弃用标志，不影响旧包读取。
- 应用 MCP adapter 改用显式 Capabilities，同时保留 SDK 原有 logging 和 tools.listChanged=true 声明；工具仍由 middleware 动态分派，不注册静态副本。
- 插件 HTTP 代理使用 ReverseProxy.Rewrite，目标 scheme、host、完整路径和查询仍来自经过授权的插件 endpoint，不拼接公开路由；RawPath 同步采用 endpoint 的编码路径。签名验证、请求体、业务请求头、升级/流式代理、错误处理和活动调用排空机制保持原有链路。转发来源头按 Rewrite 标准语义清理后由 SetXForwarded 生成，不将客户端自报值当成可信代理来源；插件鉴权使用签名身份，不依赖这些头。
- 最新主干的 Python worker 池代理同样迁移至 Rewrite；保留请求路径、原始查询、服务凭据、worker 轮选和仅建连失败时的切换，来源头使用 SetXForwarded。固定能力 worker 和 Go gateway 的路由归属不变。
- LLM 测试代理使用 Rewrite 和 SetURL，保留原请求 Host；代理凭据不转发到模型服务。

主干已删除 issue 最初列出的 session_owner_proxy.go，本次不重建该实现。

## 验证

复用并运行 pluginhost、sessionmcp、runner/execution、runner/llm、server 及 CLI daemon 的相关测试。在已有签名代理与排空测试中加强目标 Host、编码路径、查询和 Content-Type 断言，不增加测试用例。通过原有 Scheduled slow checks 在实际 Linux runner 执行三个 Go 模块的 make staticlint；PR CI 继续按原有受影响范围验证。

## 非目标

不继续调整 Python 测试数量、并行参数或 CI 分片，不升级 Go/MCP 依赖，不修改公开 API、鉴权协议或插件生命周期。
