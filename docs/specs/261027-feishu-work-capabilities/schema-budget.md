# 托管飞书单工具参数定义预算修复

现场新连接的完整目录因 docs_blocks_create 参数 schema 超出残留的 32000 字节限制，导致同一目录的消息工具也无法加载。之前已按可信 Host Admission 放宽目录总量，但遗漏了单工具预算。SW cc740ce 经真实 MCP SDK/HTTP ListTools 导出该工具：完整定义 142811 字节、InputSchema 142581 UTF-8 JSON 字节。

仅服务端权威 Admission.ExpandedToolCatalog 使用单工具 256 KiB；普通 MCP 仍为 32000 字节。原有 512 工具、2 MiB 总目录预算及普通目录预算不变。不截断字段、不逐项跳过失败工具，也不改授权、SW、PA、SDK、runner 或工具执行流程。错误报告安全工具标识、实际 UTF-8 JSON 字节与上限；URL 等非普通标识脱敏。

覆盖入口为 sessionmcp Dispatcher Inspect 与目录装载共享的 listToolsForAdmission；不新增模型常驻 schema，沿用现有 lazy 发现。离线 fixture 保存完整真实工具，无业务执行与凭据。真实 HTTP MCP 与 SDK 目录测试证明大文档工具和 message_send 同时可发现、connection_id 仍隐藏、reference_scope 与业务字段保留、零业务调用。合成矩阵覆盖普通 33k 拒绝、托管 142k 接受、256 KiB 精确边界及总量/数量上界。
