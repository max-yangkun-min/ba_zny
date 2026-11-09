# 实施与验证

- [x] 盘点全部 16 类操作、文件内容和 MCP stdio 消费方。
- [x] 定义强类型 schema，reserved 旧 envelope 字段；同步两端生成代码。
- [x] BSS 逐方法适配现有 CLI，移除对外 JSON 请求/响应透传。
- [x] BA 业务结果直接读取 protobuf，保留 presence、取消、文件和 MCP 语义。
- [x] schema 静态核对及生成代码逐字节复现。
- [x] 完成 247 最终回归和真实进程链路验证，记录证据与未解决的既有失败。

交付方式：BSS / BA 各一份互链 PR，保留 OPEN，不合入或部署。

具体验收标准见 requirements.md，协议、迁移和资源边界见 design.md。
