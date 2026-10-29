# 内置知识库插件与管理入口（#4084）

用户确认知识库插件化应保留原有能力，由产品内置插件对接现有 Hub。这取代 [#3311 的入口退出决策](../261005-plugin-host/knowledge-library-retirement.md) 中外置交付、删除页面的部分；不撤回统一引用、工具发现与历史 evidence 的方向。

## 所有权

Hub 继续拥有库、文档、索引、PDF/OCR、外部引擎、共享/市场及权限。BA 不建数据库、不迁移旧数据，也不把索引逻辑复制进平台。`builtin/plugins/knowledge-library` 随既有 builtin 镜像路径交付，拥有 Hub 管理适配及插件工具；平台只注册该随产品交付的来源。

Go 在默认插件清单和账号候选中加入知识库，通过既有 dispatcher 执行来源授权、会话所有权、引用与 evidence。插件的服务端 Hub 适配复用现有 Python 账号凭证和异步 HTTP 请求，因此该来源的实际业务调用需要 Python；普通插件保持原有直连路径。复用已有 in-memory MCP bridge，避免另起常驻进程或恢复已删除的通用内置插件目录扫描。

首页首条消息会先准备插件配置并激活来源。内置知识库的配置包由 Go 本地解析，不访问商店；激活入口仍检查会话所有权，但不下载包或准备沙盒，因为这个来源始终可用。浏览器真机验收曾发现遗漏这条链路会使「去提问」的首次发送被商店 503 阻断。

知识库管理页复用原有 UI 和 Hub 管理契约，包括上传的 200MB 流式限制及上游 202/204 语义。页面继续懒加载，默认导航、商店分组、移动抽屉和管理员配置共享注册表。

## 身份与协议

浏览器仍通过 BladeClient 调用有账号鉴权的管理接口。智能体工具使用 Go 已鉴权的身份，经服务密钥保护的内部桥接调用适配器，再获取该账号的 Hub PAT；业务参数不能覆盖用户身份或 Hub 地址。工具返回不包含凭证。外部商店同名包不能替换内置来源。

“去提问”只预填标准 pluginMention，@ 选择使用同一插件候选和 context。选库 context 提供库名称、说明及范围，检索原文仍由 search 工具完成。search 的原文用既有 evidence 快照保存，流式、历史与回放沿用统一 SDK 渲染。不恢复 kb_ids/kb_note 消息字段、旧 KB renderer 或旧 CLI；search 参数中的库 ID 仅是插件内部的业务参数。

## 范围与验证

本 PR 不做旧数据迁移、不改 Hub 算法、不引入新部署变量、不发版部署。验证覆盖导航及懒加载、Hub 管理路由、上传上限/状态码、跨账号访问、工具发现、候选/context、evidence。新增源只影响知识库调用的 Python 请求量，工具目录使用插件生成的 tools.json，由 Go 本地读取，无 Python/Hub 请求；管理请求保持异步流式 IO。

## 本次验证

- `go test ./internal/host/sessionmcp ./internal/server ./internal/runner/serverapi`：通过。包含无安装记录的默认来源、账号/会话隔离、Go 本地工具发现和内部桥接 evidence 保留。
- `uv run pytest -q tests/test_builtin_knowledge_library.py --timeout=30`：4 项通过，覆盖上游 202/204、流式上传上限、候选/context/evidence、服务鉴权和工具目录生成一致性。
- Web 类型检查、生产构建、首屏静态依赖门禁及受影响文件 Biome lint：通过。
- 导航/路由/商店组件 27 项测试，SDK evidence 流式/历史 6 项测试：通过。
- Playwright 在生产 preview 中以模拟 Hub 数据验证 `/knowledge`、`/knowledge/4` 和“去提问”标准 pluginMention，未出现浏览器运行错误。此证据不等同于真实 Hub 的 OCR/外部引擎验收。

未发版部署、未改真实 Hub 数据；真实 PDF/OCR、外部引擎与网盘端到端仍需在对应部署环境验收。

Review 回归：选库 ID 在公开工具 schema 中按标准 refs 的字符串定义，调用 Hub 前转为数字；Go dispatcher 的 EntityContext 测试覆盖完整前置校验。搜索可返回最多 80 条命中，evidence 仅保存平台支持的前 20 条，30 条命中用例验证不会整批丢失引用。
