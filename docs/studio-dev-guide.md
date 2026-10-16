# Studio 开发边界

Studio 相关页面通过 BA 同源通道访问 Blade Hub 资源，由服务端处理 Hub 凭据。

请求入口见 [registry client](../web/apps/web/src/agent/api/registry.ts)，
消费入口见 [Studio 组件](../web/apps/web/src/components/studio/)，
实际页面与导航从 [App.tsx](../web/apps/web/src/App.tsx) 查询。

新增资源能力时先确认 Hub 契约，再沿客户端、页面及权限处理一起修改。
调用 BA 后端使用仓库的 `BladeClient` 封装，鉴权边界见[仓库指引](../AGENTS.md)。

本地启动见[开发指南](DEVELOPMENT.md)。开发代理与生产同源访问遵循同一鉴权路径。
