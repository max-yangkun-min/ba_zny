# MCP Apps 统一收尾需求

关联 #2270、#2538；同一个 PR 关闭本期剩余子项。

## 用户故事与验收

1. 用户在会话选择内置 Mock Center 后才能使用其能力；列表不触发下载，首次选择按现有准备链路物化到 sandbox，恢复保留选择，新会话不自动选择，失败可重试。
2. 用户在聊天卡片操作 Mock Center，工具回调绑定归档 sourceId 和原 server；平台认证与会话 ACL 校验后只在当前 sandbox 执行。重复请求不得重复执行副作用。
3. 用户可在桌面展开为右侧面板、移动端展开为全屏；保持同一 iframe 实例，展开收起不丢状态、不重新读取资源或调用工具。
4. App message 进入带来源、可查看/移除的当前会话待发送区；用户确认前不发送、不启动 turn。update-model-context 明确 unsupported，自动上下文能力由 #2338 承接。
5. 刷新、恢复只读归档；取消选择后历史卡片继续按原来源操作。WebSocket 与 REST history 的结果与卡片终态一致。
6. CSP、permissions、visibility 必须实际执行；非法来源拒绝，app-only tool 不进入模型索引与发现结果；平台凭据不转发给 MCP。
7. 内置 Mock Center Connector 随交付提供，无外部 CDN，连接现有演示数据中心；用户能选择业务数据集/数据表、查看真实样例、编辑分析问题并加入待发送区。在 box 隔离环境中通过真实 sandbox 和真实浏览器验证内置 Web/SDK、桌面/移动、离线、错误、取消、重复请求和历史恢复。

## 非目标

不做自动 update-model-context、通用上下文架构重构、daemon 插件执行、自动激活/更新、OAuth 页面、生产部署或发版。#2338 保持开放；#2283 独立于本轮。
