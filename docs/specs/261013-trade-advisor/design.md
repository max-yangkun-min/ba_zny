# Trade Advisor 首期导入

## 目标与基线

以 `stock288-tdx-work` 为业务基线，仿照 Personal Agent 在 `apps/` 拥有独立应用、数据与启动入口，消费 monorepo 内公开 BA SDK。保留选股、持仓、复盘、分析方法、用户管理、行情源配置和 AI 对话。按用户要求采用 React + Node/Fastify + SQLite，完整移除 PocketBase。

不实现券商下单、自动实盘交易、桌面/Android 打包、发布或生产部署，不迁移原线上数据。

## 所有权与调用链

- `server/index.ts` 持有 Fastify 业务 API、静态文件、鉴权与 Python 代理；`server/store.ts` 通过 node:sqlite 保存用户、会话和业务记录，独立于 PA 与 BA 的数据库。
- 用户密码使用异步 scrypt，令牌哈希持久化，7 天失效；修改密码撤销该用户现存会话，禁用用户每次请求实时生效。初始管理员用本地生成、完成后删除的一次性 bootstrap.secret；不开放注册。
- 业务数据接口 `/api/records/:name` 仅允许明确的业务类型。业务记录 owner 由服务端确定，列表、修改、删除均核验归属；公共策略仅管理员可写。保留用户名/角色/额度管理，禁止删除或降级最后有效管理员。
- 前端业务客户端 `src/data-client.ts` 与 BA 客户端分开。策略 Markdown 直接存 SQLite；推荐的 picks/market_snapshot JSON 字段写入时解析，保证前端能继续读取数组。
- 行情网关保持原有额度与数据源逻辑，独立 Python 进程，不进入 BA Python 协程热路径；只监听 127.0.0.1:8767。Node 转发业务令牌，Python 通过 Node `/api/auth/me` 核验身份。
- 唯一 BladeClient 负责公开 BA 鉴权、会话、流式及历史。ChatView 在助手打开后按需加载；业务引擎复用客户端，声明 Solution、Skill 和 gap-up-data CLI。SDK 完整样式本地生成/交付，避免旧 Tailwind 处理新 SDK 样式失败。
- BA 沙盒须能访问应用 `/agent/gap_up_cli.py` 及业务 API。localhost 只支持本机页面开发，真实接线须提供浏览器与沙盒都可达的地址。
- 不修改共享 SDK、BA 协议、内置 Web、扩展或 PA 行为；流式/历史渲染交给 SDK。

## 启动与持久化

web pnpm workspace 加入新包，SDK 用 workspace:*。应用 scripts 与 PA 一样提供 dev/build/start，Node 启动并监督 Python 行情子进程。开发前端 21030、Node 21031；构建后的 Node 同时服务静态页面和 API，数据统一在 data/。不新增部署环境变量。

旧 SDK 压缩包、PocketBase 依赖与迁移、可执行文件、部署备份、数据库和签名密钥不导入。移除原 service worker，避免持久缓存旧入口及跨应用删除缓存。

## 验收

1. workspace frozen install、typecheck、生产 build 与原离线业务测试通过。
2. 空数据目录首次初始化、重复初始化关闭、错误密码、跨用户读写隔离、策略权限、密码重置/禁用后令牌失效、重启保留数据与会话，有真实 SQLite/Fastify 回归证据。
3. 生产页面深链、API、CLI 静态文件与本地 SDK 样式可访问；冷启动不加载 ChatSurface。
4. 真实 BA 登录、沙盒取数与实时行情依赖可达服务和用户授权；未验证时明确记录，不用编译通过代替。

## 已有验证证据

- frozen install、typecheck、生产 build、ruff 检查通过。
- Node/Fastify + 真实 SQLite 回归、前端业务逻辑检查、49 个离线 Python 测试通过；新增周度候选评分回归，修复原代码未定义 market/fund 变量导致的运行失败。
- 本地生产服务验证登录、额度查询、/holdings 与 /review 深链、业务 CLI 和 SDK 样式资源；Chrome 实际登录及手工保存测试持仓成功。外部行情当前不可用时页面明确显示数据不足，未用模拟行情代替。
- 本轮未验证真实 BA 授权/远端沙盒调用、通达信授权行情与正式部署。首屏业务代码仍沿用原页面集合，构建有大包提示；聊天约 1.1 MB 的独立块不作为 HTML modulepreload。

审查修复：六个业务引擎统一使用 `sendAnalysisTask`，快照与分析要求经 `attachApp/getContext` 进入标准 app_context，由 BA ContextProjector 处理；用户消息只包含本次任务意图。应用令牌统一为 CLI 读取的 `GAPUP_APP_TOKEN`。持仓页面删除调用使用独立命名的持久化 helper，避免与本地事件处理函数相互遮蔽。
