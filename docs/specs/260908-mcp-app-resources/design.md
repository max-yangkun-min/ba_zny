# MCP Apps 资源留档

关联 #2270、#2284；依赖 #2275 的会话 MCP 运行入口、#2276 的工具发现和 #2277 的固定 CLI 元数据制品。

## 来源与执行

Engine 构造 `MCPAppResources` 并把 `enrich_bash_result` 绑定为 BashToolProvider 的 `result_enricher`；归属判定复用同一个 `PluginMCPRuntime`，归档写入会话元目录 `mcp-apps/`（与 `plugin-mcp/` 并列），写文件复用会话存活 mutation guard。

前台 Bash 完成已注册 MCP 入口调用后，Host 将实际命令与该会话保存的入口比对，同时核验 CLI 的 `mcp2cliCall.toolName` 与工具映射。参数取自 CLI 已解析的调用记录，不复制 CLI 参数解析器。调用记录由固定 CLI 覆盖生成，不能采信 server 伪造的同名字段。

复杂 shell 和无法确定来源的 ui:// 输出保留普通工具结果并报告界面不可用，不猜 server、不额外联网。普通 resourceHTML 与 HTTP 预览保持现有语义。daemon-backed 会话在归属判定前即被拒绝（`PluginMCPUnsupportedRuntimeError` 先于任何状态读取），ui:// 声明降级为普通文本并明确报错，全程零 daemon RPC。

工具列表或调用结果声明的 ui:// 资源由原 server 读取，继续经过同一会话 command_runner 和 mcp2cli；Host 不直连 MCP。接受规范的 text 或 base64 blob HTML，校验 UTF-8、text/html 类型与 mcp-app profile，容忍媒体类型参数空格和顺序。读取上限 80 秒，单 HTML 上限 2 MiB，超过或失败不抹掉普通工具结果。后台 Bash 本切片不自动生成卡片。

## 留档与协议

Host 会话元目录保存随机 sourceId 对应的 server alias、plugin、toolName、原始参数、结果、HTML、mimeType 和资源元数据。文件写入复用会话存活 mutation guard，删除后不能重新建回会话文件。sourceId 不以当前插件选择为权限条件；后续 App 请求必须通过平台认证与会话 ACL，再读取这份原 server 记录。

既有 `_meta.ui` 信封新增 `mcpApp`，HTML 仍放 resourceHTML。mcpApp 包含 sourceId/resourceUri/mimeType/resourceMeta/toolInput/toolResult；不含真实凭据或可执行 server 配置。CLI 调用记录从普通输出删除；UI 信封在入历史/模型上下文前分离，HTML 不进入模型工具正文。

Python 与 Go 的 UI 提取器保留相同字段；SDK 的投影内容和 toolPreview 事件保留 mcpApp。历史、刷新和恢复只读已保存卡片，不重新执行资源读取或工具调用。AppBridge 渲染与交互由 #2278/#2279/#2287 继续实现。

## 历史卡片回调

`MCPAppToolCalls` 只接受会话、留档 `sourceId`、实例请求标识、工具名和参数。归档时会签发原 server 中 MCP Apps 可见工具的 wire id 名单（缺省 visibility 同时对 model/App 可见）；回调只能调用该名单，不能跨 server 或触及平台工具。它拒绝任意 App 传入的 server、URL、命令或别名。取消插件选择不会改变该 source capability。

Server route 在每次调用前完成平台认证和会话 ACL；服务本身不缓存授权。它在实际 MCP 调用前以 `sourceId + requestId` 落盘 claim，成功结果回放已保存响应；执行中或未确认完成的请求不会因为刷新或重试重复执行。平台将来接入 `ui/message` 与 `ui/update-model-context` 时同样带该来源，分别走已有用户消息通道与 ContextProjector contribution，不能伪造普通用户输入或覆盖已注入历史。

## 验证

- 同名工具分属多个 server 时按入口和原始 toolName 精确取资源；未知来源零资源请求。
- 列表 meta/_meta 中的 UI 声明、复杂参数、资源缺失/超限/超时/认证失败，均保留普通结果。
- HTML 与安全元数据留档，流式和历史字段一致；另一个会话不能使用该 sourceId。
- 取消插件选择不触发资源删除或卡片重读；本切片不新增取消逻辑。

不做前端代理部署、AppBridge 实现、跨调用 HTML 缓存、任意 Bash URL 自动取资源或新的 MCP 协议客户端。
