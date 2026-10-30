# T1 本地实现与验收记录

2026-10-29。本次只实现修订设计中的 T1，两个仓库均为本地提交，未 push、未创建 PR、未部署或使用真实邮箱账号。

## 交付边界

- BA 内置注册表定义 provider、MCP 路径、应用身份要求和文件限额；按连接器绑定 broker、准入、私有状态保护及文件通道。只有已切换到 device/managed 契约的内置包进入托管路径，现有邮箱 stdio 包在 T4 前继续按原逻辑运行。
- SW 保留飞书 `/mcp`，新增仅含 `connection_verify` 的 `/mcp/mail`。两入口共享逐请求 PAT 校验、分别创建工具目录。邮箱只持久化待连接记录，明确返回尚未授权，不模拟协议登录成功。
- SW 连接列表、创建、详情、核验、断开和附件入口按 provider 分派。View 提供服务端生成的公开身份及页面 URL。授权页面、凭据提交、订阅和邮件诊断由 T2 交付。
- artifact 存储抽取到公共包；飞书仍校验真实 app_id，保持原目录、配置与幂等请求身份。邮箱不需要 app_id，上传与服务端下载产物分别受限。BA 使用同一文件桥接并按连接器选择限额。
- SDK 增加 managed 授权类型、公开身份和可选 app_id 文件作用域，更新生成的公共 API 报告与 README。不改聊天事件或 Python 热路径。

## 覆盖面扫描

已按 `.claude/skills/coverage-scan/SKILL.md` 扫描调用、消费和输入形态：

| 消费方或入口 | 本次处理与后续边界 |
| --- | --- |
| BA REST 授权、核验、断开、文件与 Go MCP dispatcher | 共同使用注册表和当前用户绑定；不新增 Python 往返 |
| 工具发现、普通调用、生命周期调用、私有结果状态 | 按连接器选择托管策略；远端状态不能覆盖 PAT/启用意图；connection_id 固定注入且从模型 schema 隐去 |
| SDK 资源与生成类型 | 修改 agent-client 契约；REST 生成类型无差异；Python SDK 无独立连接器授权枚举 |
| agent-react、内置 Web、扩展、嵌入式聊天 | 共用连接面板；托管页面 UI 随 T4 交付，本次不提前切换品牌包；相关类型检查及飞书组件回归通过 |
| PA 服务与设置 | 托管目录、推送绑定和身份比较随 T5 交付；现有 browser/device 投影在包切换时同步，不提前放行未实现的邮箱 UI |
| 流式、历史、停止与恢复 | 本次未增加聊天事件路径；SDK 既有流式/历史一致性套件通过；连接停用与调用池仍沿现有准入重查 |
| 旧邮箱配置与连接行 | 清理属于 T4，本次不执行数据删除；届时按设计验证 SQLite/PostgreSQL 与 prepare_once |

输入测试覆盖两个邮箱品牌、个人包伪装、伪造包内 URL/header、固定参数覆盖、跨用户会话和连接、无 app_id 的邮箱引用、带伪造 app_id 的邮箱引用、飞书缺失/更换 app_id、文件边界、远端私有状态和两入口同名工具。

## 已运行验证

本机 Go 使用 `/opt/homebrew/opt/go@1.26/bin/go`（1.26.4）；SW 目录默认 PATH 中的旧 Go 无法解析现有 go.mod，未修改 go.mod 或宿主配置。

| 目录 | 命令 | 结果 |
| --- | --- | --- |
| BA `ba` | `go test ./internal/host/sessionmcp ./internal/host/feishu ./internal/server` | 三包通过 |
| BA `web` | `pnpm install` | 成功，lockfile 无变化 |
| BA `web` | `pnpm --filter @blade-hq/agent-client typecheck` | 通过 |
| BA `web` | `pnpm --filter @blade-hq/agent-client test` | 714 通过，2 跳过；跳过为既有用例 |
| BA `web` | `pnpm --filter @blade-hq/agent-client gen:types:check` | 通过，无生成类型差异 |
| BA `web` | `node scripts/public-api-report.mjs packages/agent-client --check` | 通过 |
| BA `web` | `pnpm --filter @blade-hq/agent-react test --run tests/device-connection.test.tsx tests/feishu-official-template.test.tsx tests/pa-managed-push.test.tsx tests/connector-auth-link.test.tsx tests/account-connectors.test.tsx` | 74 通过 |
| BA `web` | `pnpm --filter @blade-hq/agent-react typecheck` | 通过 |
| BA `web` | `pnpm --filter @agent/web typecheck` | 通过 |
| BA `web` | `pnpm --filter @blade/browser-extension typecheck` | 通过 |
| BA `web` | `pnpm --filter @agent/personal-agent typecheck` | 通过 |
| BA `web` | `pnpm --filter @agent/personal-agent exec tsx --test tests/feishu-connector.test.ts tests/managed-push.test.ts tests/connectors-layout.test.ts tests/connector-recovery.test.ts` | 33 通过 |
| BA `web` | `pnpm --filter @agent/personal-agent test` | 319 通过，1 项基线失败，见下文 |
| BA 根 | `uv run pytest -q -n 4 --dist loadfile --timeout=30 tests/test_session_mcp.py tests/test_tool_providers_runtime.py tests/test_session_message_queue.py` | 39 通过 |
| BA `ba` | `go vet ./internal/host/sessionmcp ./internal/host/feishu ./internal/server ./internal/host/managedconnectors` | 通过 |
| SW 根 | `go test -race ./internal/server ./internal/feishu` | 两包通过 |
| SW 根 | `go test -race ./internal/managedfeishu ./internal/connectors ./pkg/core` | 前两包通过；core 的宿主 Hook 用例失败，见下文 |
| SW 根 | `go vet ./internal/server ./internal/feishu ./internal/artifacts ./internal/mail` | 通过 |

BA SDK 提交的预提交钩子还执行了 `cd web && pnpm -r typecheck`，所有 workspace 包通过。两个仓库 `git diff --check` 均通过。真实 HTTP MCP 测试同时验证 schema 隔离和固定参数；生成字节流覆盖实际 multipart 上传与私有下载，不只校验常量。

## 基线问题与未验证项

PA 初次全量运行有两项基线失败，已通过 `git archive docs/mail-managed-by-sw apps/personal-agent` 的原始源码副本重现：

- 飞书详情布局断言仍假定没有品牌图标。已单独修正断言，保留只有一个标题、不出现重复信息卡的检查；对应飞书回归通过，没有修改 PA 产品代码。
- `tests/workspace.test.ts` 的“标题会话不注册应用工具”仍调用已退役的标题会话执行链，报“标题不应请求应用工具”。本次保留此无关基线失败，不宣称 PA 全量通过。

SW `pkg/core` 的 `TestHookBootstrapPublishFreezeAndHTTPDelivery` 在 macOS 宿主失败。使用系统 Python 3.9 和已有新版 Python 重试均失败；直接运行未修改的 `pkg/core/hook_runner.py` 显示 `resource.setrlimit(RLIMIT_AS, ...)` 报 `ValueError: current limit exceeds maximum limit`。未禁用限额、未跳过测试、未修改 Hook 代码；指定的 server/feishu race 验收已通过。

未做 T2/T3 邮件授权、收信、分级、摘要、发信及其他操作；未做 T4 包切换、工作区重名换名和旧数据清理，未做 T5 PA 推送通用化。未验证真实 SSO、授权页面、服务商风控、线上地址、部署或 PostgreSQL 清理。BA 原未跟踪目录 `docs/specs/261015-connector-in-chat/` 未改动。
