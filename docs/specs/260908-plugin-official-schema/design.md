# Agent Plugins 1.0.0 schema 来源

2026-09-08 从官方 canonical URL 原样获取，运行时仅使用本地文件，不联网解析 schema。

- 来源：https://agent-plugins.org/schemas/1.0.0/plugin.schema.json
  SHA-256：`0a4aad95ce337878ad38802ebf0daa3fde76abe3f65400c86bcbb1ec0b3ab883`
- 来源：https://agent-plugins.org/schemas/1.0.0/mcp.schema.json
  SHA-256：`6539175bfcdf43085855183e86da40ea94b166547a72b47ae9a0a390516d3acb`

规范正文：https://agent-plugins.org/specification 。正文优先于 schema：未知 manifest 顶层字段报告并忽略；非对象 extensions 报告并忽略；未知 namespace 内容不验证。核心字段仍严格校验。MCP 按单 server 校验，不支持 SSE 时明确跳过，不能误当 Streamable HTTP。

## 本次范围

本次实现官方 schema 与 manifest 失败边界。列表不下载和会话准备由 #2272 承接；路径/stdio/HTTP 运行语义与 BA 扩展由 #2274 承接；不改既有文件投影生命周期。现有有界 no-follow 读取继续拒绝 manifest 符号链接；包解压已拒绝符号链接，不扩大归档支持范围。
