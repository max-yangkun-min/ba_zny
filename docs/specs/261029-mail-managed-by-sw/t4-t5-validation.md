# T4/T5 本地实现与验收

日期：2026-10-30。BA 分支 `feat/mail-managed-by-sw`，在已提交的 T1 上继续。SW 分支 `feat/mail-managed` 仅用于读取最终 T2/T3 契约，未修改、提交或部署。指定的未跟踪 `docs/specs/261015-connector-in-chat/` 未改动。没有 push 或创建 PR。

## 提交与范围

- `46b139de6 refactor(connectors): 抽离通用托管连接与附件传输`：独立搬迁，飞书授权规划和能力检查保留在 feishu 策略。
- `87685962a feat(connectors): 将邮箱包切换为托管连接并清理旧数据`：两品牌只保留两个 JSON，业务操作 11 个，生命周期 3 个隔离；删除旧运行时、生成器及专用测试；Go 启动定向清理旧数据。
- `dbb792bb4 fix(connectors): 下载附件重名换名并验证邮箱文件限额`：复用工作区上传的换名、排他创建；真实字节传输验证 15/25 MiB。
- `9d660a77a feat(connectors): 共享连接界面支持托管邮箱页面与核验`：SDK SW 状态类型和共享入口，保持飞书二维码校验不变。
- `1d2fac8d6 feat(pa): 按托管连接统一绑定并校验消息推送`：PA 路由、元数据迁移、身份逐项核验、摘要公开引用、设置和事件 Skill。

实现的原因、拥有方与单点准备机制见 [设计补充](design.md#t4t5-实现补充2026-10-30)。本记录不替代 T6 的真实账号和部署验收。

## 覆盖扫描

按 `.claude/skills/coverage-scan/SKILL.md` 扫描并追踪：

| 入口或消费方 | 证据与结果 |
| --- | --- |
| 连接与授权 REST | Go connectorHandler 按名称取 broker；邮箱 MCP 地址仍由部署配置改写，不走 Python 或沙盒 stdio |
| 工具与生命周期 | sessionmcp 品牌包测试核对业务 11 个、生命周期 3 个隔离；既有 T1 固定 connection_id、跨用户和来源校验测试继续通过 |
| 启动恢复 | Go pluginconfig 在加载密钥前执行；SQLite/PG 唯一键准备记录与删除同事务，多准备者不会重复删新绑定 |
| agent-client | managed 授权类型、邮箱实际 authorization_required/connected 状态、生成类型检查、测试和构建 |
| agent-react | ConnectorConnection 统一分流，托管链接只取服务端 View，校验协议、凭据、查询、片段及当前连接路径；飞书二维码白名单不变 |
| 内置 Web | ConnectorsPage → AccountConnectors；聊天 ConnectorPanel → AccountConnectors；实际生产浏览器检查 |
| 浏览器扩展、嵌入式 SDK | 扩展侧栏 ChatView → 共享 ConnectorPanel → AccountConnectors；嵌入式 SDK 同链路。扩展 Tailwind 已扫描 agent-react；扩展全量 typecheck 通过。未安装扩展或运行独立嵌入宿主页 |
| PA | 设置、推送地址管理、聊天连接卡片 → 相同共享组件；服务端回调显式传连接器名称，PA Tailwind 补扫描托管组件 |
| Python SDK | 没有独立的连接授权 View 类型，未新增副本 |
| 实时与历史 | 真实 push 接收后，PA changes 订阅收到 channel 通知；同一路由历史与重开 SQLite 查询完全一致，摘要类型与公开引用在持久队列中保留 |

只读采样本机 `workspace/.sessions.db`，其中没有 connector_connection/plugin_configuration 表，未读取任何凭据。输入形状依据 SW 实现、T2/T3 最终文档以及带真实 HTTP/MCP 序列化的测试夹具；没有把历史本机数据当作当前 SW 状态。

## 需求用例与测试

| 用例 | 测试 |
| --- | --- |
| 飞书、QQ、网易同用户并存，跨用户隔离 | PA managed-push：同一用户飞书和双品牌邮箱并存；BA TestManagedMailUsesDeploymentRouteAndIsolatesFixedArgumentsAndSchemas |
| 串连接、伪造 app_id、邮件无 app_id | 上述 PA 实际 POST 测试与 BA T1 文件来源测试 |
| 暂停不误恢复、重试同 token、旧元数据迁移 | PA 邮箱暂停保留 token；旧飞书绑定迁移只补元数据；既有暂停、绑定失败重试测试 |
| 超时返回 503 不删除 | PA managed status check 有界读测试、实际推送网络不可用测试；普通推送不查询 BA |
| 权威删除/替换返回 410，其他连接不动 | PA 邮箱暂停/权威替换测试；既有飞书确认移除和列表清理测试 |
| 邮件摘要、重复不 wake | PA 三连接同用户测试，实际 POST 重复返回 duplicates=1，三条新事件仅 wake 三次 |
| 摘要工具引用保留 | pushEventData 只投影原 mail_id/reference_scope，核对来源后提供 mailReferences；原始负载继续不进入 Context |
| 变更流与历史一致 | PA 邮件摘要的变更流通知、查询历史和重启后的投影一致 |
| files.read 上传、15 MiB/15 MiB+1 | TestManagedMailFilesReadAndWriteExactLimits：真实会话文件经 HTTP multipart，超限不访问 SW 上传接口 |
| 25 MiB/25 MiB+1 下载 | 同测试：完整 25 MiB 字节落到工作区并比较内容；超限拒绝 |
| 下载重名不覆盖、损坏无半文件 | TestManagedDownloadRenamesWithoutOverwriteAndRejectsCorruption、既有 TestManagedDownloadFailuresDoNotPublishOutputFile |
| 清理幂等、并发准备、失败回滚、保留其他连接 | TestPurgeLegacyMailSQLite / TestPurgeLegacyMailPostgres：8 个并发准备者；故障回滚配置及标记；飞书和其他连接保留；重复启动保留新绑定 |
| 两品牌共享 UI、卸载停止回写、暂停保持 | agent-react 托管连接、AccountConnectors 和 PA 设置适配测试 |

## 实际命令与结果

以下均实际运行，未用源码阅读代替测试。测试中的 SW、MCP、邮箱状态与身份为本机夹具，不是线上账号。

| 命令（工作目录） | 最终结果 |
| --- | --- |
| `go test ./internal/host/... ./internal/server/...`（ba，配置临时 BLADE_AGENT_TEST_PG_URL） | 通过，17 个有测试的包通过；server 52.809s |
| `go vet ./...`（ba） | 通过，退出码 0 |
| `BLADE_AGENT_TEST_PG_URL=... go test -v ./internal/host/pluginconfig -run TestPurgeLegacyMail`（ba） | SQLite 和 PostgreSQL 均实际通过；PG 容器为 postgres:16-alpine，实测版本 16.14 |
| `uv run pytest -q tests/test_plugin_config.py tests/test_plugin_config_gate.py tests/test_plugin_catalog.py tests/test_connector_generator_save.py tests/test_erpnext_connector.py host/tests/test_connector_context.py host/tests/test_connector_manifest_detection.py server/tests/test_plugin_catalog_routes.py`（BA） | 58 passed |
| `uv run pytest --collect-only -q \| tail -3`（BA，启用 pipefail） | 6402 tests collected，无收集失败；有既有 SWIG 弃用提示 |
| `pnpm install`（web） | 通过，锁文件无变化 |
| `pnpm -r typecheck`（web） | 通过，包含 Web、PA、浏览器扩展和各 SDK；最后补测与提交 hook 均通过 |
| `pnpm --filter @blade-hq/agent-client test`（web） | 714 passed，2 skipped |
| `pnpm --filter @blade-hq/agent-react test`（web） | 906 passed，21 skipped |
| `pnpm --filter @agent/personal-agent test`（web） | 323 passed，1 个已知标题会话基线失败，详见下文 |
| `pnpm --filter @agent/web build`（web） | 通过，有既有大 chunk 提示 |
| `pnpm --filter @agent/personal-agent build`（web） | 通过，包含服务端 bundle |
| `pnpm --filter @blade-hq/agent-client build`、`pnpm --filter @blade-hq/agent-react build`（web） | 通过 |
| `pnpm gen:types:check`（web/packages/agent-client） | 通过，生成类型无差异 |
| `git diff --check`（BA） | 通过 |

PostgreSQL 以本机 Docker 临时容器 `ba-mail-t4-pg` 运行；测试使用独立 schema，包含并发唯一键和事务回滚验证。完成后删除临时容器，不留下服务或测试数据。

## PA 已知基线失败复现

当前完整 PA 测试只有 `tests/workspace.test.ts:11` 的“标题会话不注册应用工具，创建与配置同步均不带空 MCP 来源”失败：`Error: 标题不应请求应用工具`，调用栈为 blade.ts:51 ensureProvider → blade.ts:59 connect → workspace.test.ts:41。

在独立临时工作树检出本地 main `7fda2c3e9265`，执行：

```bash
cd /tmp/ba-mail-main-baseline/web
pnpm install --offline --ignore-scripts
pnpm --filter @agent/personal-agent exec tsx --test tests/workspace.test.ts
```

同一测试和相同调用栈失败，另一个 workspace 用例通过。main 与本分支的 workspace.test.ts SHA256 都是 `bdb551453357dd1926bce2cf354ccd9d7f10f395c0de7db19b78396285c5adab`。未修改或跳过该基线测试；没有把 PA 全量测试描述为全绿。

## 生产构建浏览器检查

用 `vite preview --host 127.0.0.1 --port 43291` 服务实际 Web dist，Playwright 使用本机 Chromium，接口由浏览器夹具提供：

- 新浏览器上下文直接深链 `/connectors`，打开品牌连接面板，“前往连接邮箱”链接正确；页面截图已人工查看。
- 新上下文从首页进入，关闭浏览器缓存；首页实际请求不包含 ConnectorsPage 模块。
- 点击侧栏连接器，将 ConnectorsPage 网络响应挂起，外壳、用户信息和首页原内容保持显示；释放响应后进入连接器，托管面板正常打开。
- 没有修改路由加载机制，也没有预热全部页面。此项证明生产构建冷启动/切换与共享面板可用，不证明实际 SW SSO 联通。

## 引用清理与边界

实际执行广域命令：

```bash
rg -n 'connector_runtime/mail|sync_mail_connectors|authorization_code' builtin scripts tests ba host server web/packages apps
```

旧邮箱运行时与生成器为 0 命中。按字面检查仍会命中以下既有、与邮箱无关的内容，未越界删除：

- tests/test_sdk_authorization.py：SDK/扩展 OAuth 授权码测试；
- server/src/blade_agent/server/routes/extension_auth.py、sdk_authorization.py：SDK、Android、桌面 OAuth 授权码；
- server/src/blade_agent/server/static/swagger-ui/swagger-ui-bundle.js：内置 Swagger 的标准 OAuth 流程。

因此没有宣称这条广域正则完全清零。两品牌、连接器运行时、Go 连接器和 PA 中已没有邮箱授权码配置入口。历史 spec 保留原语境，仅新设计说明取代关系。

## 未验证与注意事项

- 没有使用真实 QQ/网易、真实 Blade SSO、正式 BA/PA/SW 或跨机网络；服务商风控、真实收发/送达、MOVE 支持及停止沙盒后的联合收信属于 T6。
- 没有运行完整 Python 回归、浏览器扩展安装或独立第三方嵌入式宿主；受影响 Python 测试、全量收集、扩展类型检查与共享组件测试通过。
- 旧 BA 两品牌连接清理是明确批准的一次性删除；升级后用户需要在 SW 重新连接。不会迁入旧授权码，其他连接器、用户文件和 PA 既有 token 保留。
- BA→SW 地址、浏览器 SW 公开地址和 SW→PA publicUrl 仍需实际部署配置。只有接口夹具与构建通过，不能替代部署连通验收。
- PA 全量仍有上面的 main 基线失败；广域 authorization_code 正则仍有合法 OAuth 命中。这两项明确保留，不以本次邮箱迁移掩盖或删除。
