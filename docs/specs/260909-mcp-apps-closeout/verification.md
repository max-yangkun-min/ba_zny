# MCP Apps 收尾验证记录

日期：2026-09-10。PR：#2543；分支：feat/2270-mcp-apps-closeout。基线 422812be0，首轮实现 57faee8db，真实浏览器修复 8299743b，后续修复以本记录所在提交为准。最终 CI 与合并 SHA 由 PR 留档。

## 环境与边界

box 隔离目录 /tmp/ba2270-closeout，服务 ba2270-server、ba2270-mock-center，真实 sandbox blade-user-1-default（测试用户 -1）。生产 box-ba 未替换。Web 经 SSH 转发 localhost:29337，SDK 使用仓库 mcp-apps-dev.html 完整 ChatView 接入页（localhost:5931）。登录使用正常签名 cookie，另以 dev2 验证跨用户拒绝。

模型为 DeepSeek 官方 deepseek-v4-flash。模型凭据只配置在隔离服务，不进入仓库、报告、App HTML 或 sandbox。检查 sandbox 中 API_KEY、BLADE_AUTH_SESSION_SECRET、BLADE_AGENT_LICENSE_SERVICE_TOKEN 均不存在。

Mock Center 数据源为现有 v0.0.8 镜像，内网 29338。Connector 通过正常插件选择/准备链路读取目录、schema 和只读 SQL，无直接注入聊天卡片或自动选择。独立协议/边界夹具与实际产品 dogfooding 分开记录。

测试服务使用 beta.40 基础镜像挂载当前 Python 源码与 Web 构建产物，并替换当前 Linux Go 服务和 blade CLI；这是源码集成验收，不是完整正式镜像构建或生产发版验收。

沙盒基础镜像 v0.0.30，离线安装固定 mcp2cli 3.7.0+blade.2 wheel；SHA256：6670cf45cc327daa0328e7c4917362723c089a470922f23ffb74561bb0f37262。测试 sandbox 镜像 manifest：sha256:3d16b85b8146cbc112d5f1e7f02476afb11789c21fdd8492c703d6b37643eb0a。

## 真实浏览器与模型

主要会话：2026-0909-1600-oeq2q7qb；卡片 sourceId：9cd62ba86be04b91940fbc645723067e。

最终构建复验会话：2026-0909-1709-yzeb0qym。正常选择最新内置包后，发现模型使用 head 管道造成来源丢失；补充插件指引说明完整命令与卡片自动展示的关系。普通业务请求随后成功生成最新卡片，读取 legal/contracts，停数据源后明确失败，刷新仍保留法务数据和错误，启动数据源后重试成功。

| 场景 | 观察结果 |
| --- | --- |
| 正常选择/准备 | 新会话不默认选择。手动选择 Mock Center，失败保留选择，可重试至 ready；open_mock_center 对 model/app 可见，inspect_dataset 仅 app 可见 |
| 模型生成卡片 | DeepSeek 调用正常 session sandbox 命令，归档实际 ui:// HTML，Web 实时卡片出现；刷新历史仍显示 |
| 数据浏览 | legal/contracts 返回 6 条真实演示合同；切换 marketing 和 finance，finance 的 chunks/reports 表切换可用 |
| 待发送区 | 编辑问题、加入、查看、移除。加入前后无模型回合；确认才发送。Web 补充文字后模型准确回答 C-2024-002；SDK 仅发送 App 内容后模型回答 6 条 |
| 桌面展开 | 1658x1003 视口右侧 760px；收起后草稿保留，同一 iframe。实际协议计数器从 1 到 2，展开不重建 |
| 移动全屏 | Web 与 SDK 在 390x844 视口均全屏，面板尺寸 390x844，控件可操作；截图在浏览器验收工具记录中 |
| 历史与取消选择 | 取消选择后旧卡片仍可查 marketing/finance；刷新前后请求记录数均为 6，不再次 tools/call 或读取资源 |
| 错误恢复 | 停止数据源后明确失败；恢复时保留最近成功界面和当前错误，仍能重试，不因错误丢失数据集选择 |
| 浏览器取消 | 暂停数据源、发起查询确认 pending，刷新离开；请求 7f62e15e-4e8b-4d3a-b1d1-21c7cffd2352:1 变为 unknown；mcp2cli 进程及临时文件均为 0；未知请求重复投递明确不自动重放 |

使用官方 App SDK 的独立浏览器协议夹具另验证：update-model-context 明确 unsupported，非文本 message 被拒绝，javascript 链接被拒绝，越权 tool 被拒绝，合法 message 被宿主接收一次，合法 https open-link 真正打开 Example Domain，App 请求 fullscreen 保留实例状态。CSP 实际注入 connect-src/frame-src none；App 外部 fetch 失败，宿主另开链接成功。夹具不作为 Mock Center dogfooding 的替代品，临时页面已删除。

## 真实 sandbox 与 API 边界

- stdio 与 streamable HTTP 均通过真实 DockerSandboxProvider、PluginMCPRuntime 调用。HTTP Connector 返回 7 个数据集和超过 500 KiB 的真实资源。
- 两个插件使用相同 server/tool 名但不同 alias，实际调用日志分别为 1 次、1 次，共 2 次，无串调用。
- 缺少凭据、401、不可达、超时分别返回 mcp_missing_credentials、mcp_authentication_failed、mcp_unreachable、mcp_timeout；结束后临时请求文件 0。
- 正常登录后同 request ID 返回 replayed，变更参数返回 409；匿名 401、其他用户 403、伪造来源/其他会话来源 404、未授权 App 工具 409。
- 仅移除测试 sandbox 网络命名空间的默认路由：公网 1.1.1.1:443 返回 errno 101，同时浏览器可通过内网 Mock Center 读取 finance/reports 6 条。已恢复默认路由。模型服务与浏览器宿主保持联网；没有声称 DeepSeek 云模型可离线。
- daemon 明确 unsupported、零插件 RPC 由相关 runtime 回归验证；没有扩展 daemon 支持。

## 修复与回归

真实验证发现并修复：内置包规范字段缺失、structuredContent 缺失、单独命令尾随 2>&1 导致来源识别失败、Go 双通道卡片投影未接线、Python 协议 null 字段被官方 SDK 拒绝、展开被 transform 容器裁切、失败刷新丢失可操作数据、ASGI 中间件导致断连未取消工具。

验证命令包括：定向 pytest（初轮 104 项；后续 resources/routes 24 项及 source/prompt 29 项）、Go projections/server 测试、agent-react 155 项、pnpm typecheck、pnpm lint、pnpm api:check、pnpm build、ruff 与 git diff --check。新增测试针对上述真实回归及 ACL/去重边界，不用单元测试代替真实链路。

首轮 CI 的六个 Python 分片、PostgreSQL、Python/Go 校验、React 18/19 均通过；Web API 文档与 output 语义 lint 问题已修正，最终 head 的 CI 结果见 PR。

CI 的 Chrome 103 兼容检查发现 Popover API 超出基线，最终使用原生 dialog.showModal/show 保持同一 iframe 并避开裁切，同时用 AbortController 事件组合代替 AbortSignal.any。pnpm lint:compat 单独通过，重新验证展开、收起、Escape 和断连取消。

线上 Codex review 因额度耗尽未执行，不能记为通过。已逐层检查最终 diff、权限、来源、历史/实时投影、消息确认、取消与离线边界；最终合并记录必须保留此审查限制。

## 保留范围

#2338 保持开放：自动 update-model-context 和通用上下文架构不在本期。App 内容必须由用户确认发送。未修改外部 Mock Center 仓库、生产服务或发布版本。

验收发现既有 nginx 日志记录 Socket.IO 查询 token，已单独登记 #2545，不在本 PR 混入日志/鉴权改造；报告不包含凭据原文。

## 后续变更（#2542）

自动 `update-model-context` 已由 #2542 交付：Server 新增 `POST/GET /api/sessions/{id}/mcp-apps/{source_id}/context` 与 CAS/幂等存储，`McpAppCard` 的 `onupdatemodelcontext` 改为经 BladeClient 保存状态。本期验收时的 unsupported 行为仍是当时的正确合同；该能力在 #2542 合入后生效，不在本文改写为更早支持。
