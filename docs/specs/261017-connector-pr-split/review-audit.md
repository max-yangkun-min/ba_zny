# 原 PR 未解决 review 审计

当前共 23 条（原 22 条加最新 1 条）。下面记录原始评论链接；修复证据在对应小 PR 交付时追加。共同根因集中在来源边界、连接状态所有权、浏览器身份和产品入口，采用五块清晰归属，不继续向原 diff 叠补丁。

- [评论 4259074705](https://github.com/blade-hq/blade-agent/pull/3494#discussion_r4259074705)：`ba/internal/server/connectors.go` — ![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub>  Restrict disconnects to actual connector names
- [评论 4259074719](https://github.com/blade-hq/blade-agent/pull/3494#discussion_r4259074719)：`host/src/blade_agent/host/resources/plugin_catalog.py` — ![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub>  Handle non-object extension manifests in connector detection
- [评论 4259232619](https://github.com/blade-hq/blade-agent/pull/3494#discussion_r4259232619)：`ba/internal/host/sessionmcp/local_connectors.go` — ![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub>  Surface snapshot failures instead of hiding connectors
- [评论 4259232630](https://github.com/blade-hq/blade-agent/pull/3494#discussion_r4259232630)：`ba/internal/host/sessionmcp/local_connectors.go` — ![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub>  Reuse cached snapshots instead of recopying every package
- [评论 4259232635](https://github.com/blade-hq/blade-agent/pull/3494#discussion_r4259232635)：`web/packages/agent-react/src/components/AccountConnectors.tsx` — ![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub>  Keep post-connect refresh failures separate from authentication
- [评论 4261037442](https://github.com/blade-hq/blade-agent/pull/3494#discussion_r4261037442)：`ba/internal/host/pluginconfig/connections.go` — ![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub>  Include connector ciphertext in the startup key check
- [评论 4261254809](https://github.com/blade-hq/blade-agent/pull/3494#discussion_r4261254809)：`builtin/clis/chrome-cli/chrome` — ![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub>  Avoid page-scoped CDP attaches when URLs collide
- [评论 4266208679](https://github.com/blade-hq/blade-agent/pull/3494#discussion_r4266208679)：`web/packages/agent-react/src/components/AccountConnectors.tsx` — ![P1 Badge](https://img.shields.io/badge/P1-orange?style=flat)</sub></sub>  Preserve bearer identity across browser authorization
- [评论 4278517357](https://github.com/blade-hq/blade-agent/pull/3494#discussion_r4278517357)：`ba/internal/host/sessionmcp/local_connectors.go` — ![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub>  Restrict local classification to reserved source namespaces
- [评论 4278517363](https://github.com/blade-hq/blade-agent/pull/3494#discussion_r4278517363)：`ba/internal/host/sessionmcp/local_connectors.go` — ![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub>  Align prefixed connector IDs with the package-name limit
- [评论 4278517367](https://github.com/blade-hq/blade-agent/pull/3494#discussion_r4278517367)：`ba/internal/host/sessionmcp/local_connectors.go` — ![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub>  Close each source file during snapshot traversal
- [评论 4278939154](https://github.com/blade-hq/blade-agent/pull/3494#discussion_r4278939154)：`web/packages/agent-react/src/components/AccountConnectors.tsx` — ![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub>  Refresh the originating list after browser authentication
- [评论 4279724829](https://github.com/blade-hq/blade-agent/pull/3494#discussion_r4279724829)：`web/packages/agent-react/src/components/AccountConnectors.tsx` — ![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub>  Expose the disconnect action in the connector UI
- [评论 4279858322](https://github.com/blade-hq/blade-agent/pull/3494#discussion_r4279858322)：`host/src/blade_agent/host/skills/use_service.py` — ![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub>  Resolve cold runtimes outside the event loop
- [评论 4280011542](https://github.com/blade-hq/blade-agent/pull/3494#discussion_r4280011542)：`web/apps/web/src/pages/ConnectorAuthorizationPage.tsx` — ![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub>  Collect required config before browser authorization
- [评论 4280177599](https://github.com/blade-hq/blade-agent/pull/3494#discussion_r4280177599)：`web/packages/agent-react/src/components/ConnectorPanel.tsx` — ![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub>  Keep unavailable selected connectors removable
- [评论 4280177619](https://github.com/blade-hq/blade-agent/pull/3494#discussion_r4280177619)：`web/packages/agent-client/src/resources/connectors.ts` — ![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub>  Clean up temporary browser authorization sessions
- [评论 4281317876](https://github.com/blade-hq/blade-agent/pull/3494#discussion_r4281317876)：`ba/internal/server/connector_management.go` — ![P1 Badge](https://img.shields.io/badge/P1-orange?style=flat)</sub></sub>  Redact remote tool definitions before saving
- [评论 4281317900](https://github.com/blade-hq/blade-agent/pull/3494#discussion_r4281317900)：`web/packages/agent-react/src/components/ConnectorPanel.tsx` — ![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub>  Exclude local connectors before plugin config loading
- [评论 4281650810](https://github.com/blade-hq/blade-agent/pull/3494#discussion_r4281650810)：`ba/internal/server/connector_management.go` — ![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub>  Run the disconnect hook before deleting a connector
- [评论 4281650828](https://github.com/blade-hq/blade-agent/pull/3494#discussion_r4281650828)：`web/packages/agent-react/src/components/AccountConnectors.tsx` — ![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub>  Keep disconnect available after a connection becomes stale
- [评论 4281869369](https://github.com/blade-hq/blade-agent/pull/3494#discussion_r4281869369)：`ba/internal/host/pluginconfig/connections.go` — ![P1 Badge](https://img.shields.io/badge/P1-orange?style=flat)</sub></sub>  Serialize state-returning calls before the revision CAS
- [评论 4296740541](https://github.com/blade-hq/blade-agent/pull/3494#discussion_r4296740541)：`ba/internal/host/sessionmcp/dispatcher.go` — ![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub>  Skip generic expiry after connector-specific expiry

## 第一块已核实

- 4259232619：成立。无效声明转为领域错误、只跳过该包；缓存/源 IO 错误透出。回归包含缓存根被普通文件占用，不再成功返回空列表。
- 4259232630：成立。承接 #3683 的散列后复用优化；缓存命中不创建暂存目录，测试验证目录 inode 保持。
- 4278517357：成立。仅两个保留来源进入本地路径，connector.crm 仍属于普通插件。
- 4278517363：成立。这里保持 slug 64 字符；第二块调用目录准备时使用 ValidConnectorName，不能对完整前缀名套 64 字符限制。
- 4278517367：不成立。defer 在 WalkDir 的回调函数内，每个文件回调返回即关闭，不在 snapshot 外层。优化后保留同样正确的生命周期。

验证：Go sessionmcp 包测试通过；未执行真实网站登录或部署。
