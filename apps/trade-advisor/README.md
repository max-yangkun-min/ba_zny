# Trade Advisor

历史资料采用独立 Python 环境（`baostock==0.9.4`、`akshare==1.19.1`），通过 `TRADE_HISTORY_PYTHON` 指定解释器，避免修改通达信 SDK 环境。管理员在历史回测页预取资料、校验价格和保存通达信快照；历史缓存与观察记录写入私有 `data/history.sqlite`。资料接入不等同回测开放，缺历史成员或完整公司行动资料仍阻断。仅前10个已观察行业进入每天北京时间09:15—09:20的采集列表，错过不补历史；手动快照保留实际采集时间。公开数据接口的使用条款仍须按部署用途核实。

借助 Blade Agent 做策略创作、选股与推荐复盘。采用 React、Node/Fastify、SQLite 和独立 Python 行情服务，使用公开 SDK。V2 分阶段实现进行中；当前上线基础版，历史回测和真实 BA/调度验收尚未完成。交易由用户自行操作。

## 开发与运行

需要 Node >=22.13、pnpm 和 Python 3.10+。免费行情使用 Python 标准库；通达信功能需另装 `tdxaidata==1.2.2` 并在「数据连接」填写授权。

建议为行情服务建立独立虚拟环境，运行 `python3 -m pip install -r requirements-sdk.txt`。设置 `TRADE_ADVISOR_PYTHON` 为该环境的 Python 绝对路径。`TRADE_ADVISOR_HOST` 可指定 Node 监听地址，默认仍为本机；Python 行情服务始终仅监听本机。安装 SDK 不等于完成授权，真实取数需在「数据连接」配置有效 Token。

```bash
cd web
pnpm install --frozen-lockfile
pnpm --filter @agent/trade-advisor dev
```

打开 http://127.0.0.1:21030。开发命令同时启动 Node（21031）、Python 行情网关（8767）和 Vite。点击“登录一路长红”打开统一登录窗口，完成后返回工作台。应用后端固定连接 `https://agent.preview.bladeai.com.cn`，凭据加密保存在私有数据目录，浏览器仅持有 HttpOnly 应用 Cookie；无需单独配置连接或应用密码。管理员按部署配置中的稳定用户 ID 指定，首个登录用户不会自动成为管理员。开发时复制 `deploy/config.production.example.json` 到 `config.local.json`，将 `publicUrl` 改为实际浏览器入口（默认开发地址 `http://127.0.0.1:21030`），`dataDir` 改为 `./data`。

```bash
# 从仓库 web 目录运行
pnpm --filter @agent/trade-advisor typecheck
pnpm --filter @agent/trade-advisor test
pnpm --filter @agent/trade-advisor build
pnpm --filter @agent/trade-advisor start
```

构建输出在 `dist/web` 与 `dist/server`。`start` 启动 Node 与 Python，Node 在 http://127.0.0.1:21031 同时提供页面、业务 API、CLI 静态资源与深链。`preview` 仅用于验证生产前端，需要已启动的 Node 后端。独立容器部署见 [部署说明](deploy/README.md)，不与 BA/PA 共用发布或数据目录。

`dev` 和 `build` 从当前安装的 `@blade-hq/agent-react` 发布包复制完整聊天样式到 `public/agent-chat.css`，不需要构建仓库内的 SDK。

`deploy/trade-advisor.service` 保留 Linux systemd 运行示例。新公网部署使用独立容器、配置和全新 data 目录，不搬迁旧试运行账号与交易数据。Node 与 Python 行情服务必须指向同一 `data/`；裸机部署时持久目录在运行目录用 `data` 软链接接入。

## 所有权与数据

- `server/`：Fastify 登录与业务 API，SQLite 用户、会话与业务记录存储；统一授权建立应用会话，业务记录 owner 由服务端写入。
- `data/`：`trade-advisor.sqlite`、规则、额度 SQLite、行情缓存与通达信私有配置，禁止入库。
- `scripts/`：独立 Python 行情、分析任务与额度服务；只监听本机，由 Node 转发；Python 通过本机 Node `/api/auth/me` 核验当前用户。
- `src/data-client.ts`：应用业务 API 客户端。BA 接口只通过 `BladeClient`。
- `public/agent/gap_up_cli.py`：安装到 BA 沙盒的业务 CLI。策略 Markdown 直接存 SQLite，不需要文件存储服务。

真实 BA 沙盒必须能访问应用地址，`127.0.0.1` 不能作为远端沙盒的业务地址。应用通过公开 SDK 在服务端保存用户各自的加密授权；研究工具只使用当前任务的受限凭据，不使用全权应用登录凭据或通达信 Token。公网产品入口为 https://trade.bladeai.com.cn；当前研究通过应用后端的工具连接接入 BA，普通用户不需要管理沙盒或连接地址。行情依赖外部来源；网络或授权不可用时会显式失败。

正式需求、结构与逐功能验收见 [V2 记录](../../docs/specs/261014-trade-advisor-v2/acceptance.md)。旧业务表保留隔离，不自动转为新版策略或推荐。回测的历史成分、复权和执行能力尚未闭环，当前明确失败，不能据此认定回测已实现。

策略编辑器支持持续对话：助手可以先澄清条件，确认后生成完整草稿，再在同一处继续修改。完整对话持久保存；每轮模型读取最近8轮和当前草稿。修改稿另存，发布仍需真实验证。运行时可展开真实过程、回答问题或停止；刷新可恢复会话。模型目录与配置冲突时明确提示，可手动选择本轮可用模型，不自动改默认配置。

免费历史资料适配器使用独立 Python 环境，避免改变通达信原生 SDK 的依赖：在独立虚拟环境安装 `requirements-history.txt`，将其解释器路径配置到 `TRADE_HISTORY_PYTHON`。BaoStock 提供未复权历史日K与日历，腾讯用于价格交叉核对，巨潮用于公司行动补充。三者取数结果保存到私有 `history.sqlite`，同参数复用缓存；它们不替代通达信行业分类。实际观察的通达信成员快照只在观察日期和时点有效，不能冒充更早历史成员。公司行动完整性未核实前，历史行业回测保持关闭。

推荐复盘提供独立入口：模拟收益由确定性程序核算；智能跟踪通过用户授权的 BA 模型分析原标的条件、风险变化及下一交易日条件观察计划。仅预取原标的最近120天日K，每只一次，不扫描行业；所有判断引用冻结证据。少于20根或超过7天未更新的日K只能判为证据不足，长窗口或其他数据条件未覆盖也不能声称已重新验证完整原策略。复盘不扣推荐额度，但智能分析会使用 BA 模型服务。原推荐、执行假设和历史复盘均不改写。

原项目 PocketBase、桌面/Android 打包、部署备份、数据库、缓存与 SDK 压缩包未导入。已有线上数据迁移、券商下单和自动实盘交易不在首期范围。


当前 `/backtest` 已提供当前行业股票池的历史价格回测：后台准备真实日历和日K，冻结当前成员、发布版本和交易假设，确认后逐决策日运行研究并计算组合。此 `snapshot-price` 模式不计公司行动，未核验历史涨跌停时按当日成交区间模拟，明确保留当前成分偏差；不要求历史成员退出、更正前财务与完整权益资料才能启动。原 `strict-pit` 模式仍使用原有核验标准。实现、预算和验收状态见 [价格回测说明](../../docs/specs/261016-trade-advisor-code-mode/snapshot-backtest-20261019.md)。

## 助手邮件

管理员在「配置中心 → 助手邮箱」开启邮件发送并保存 Resend Full access 密钥（发信域名 `agent-mail.bladeai.site` 需在该账号验证）。普通用户可查看固定发件地址，并在策略创作对话中要求助手发送正文、HTML 或研究附件；研究、复盘和观察任务可按已授权要求发送。未授权的发送先展示草稿确认，不会自动给所有研究发邮件。该地址暂不接收回复。

密钥与投递快照加密保存在应用数据库，备份时同时保留 `data/v2-encryption.key`。默认关闭，不新增部署环境变量；Resend 不可达只影响邮件操作。发送回执仅表示服务商接受，可让助手继续查询投递状态。网络不确定时必须保留原 requestId 和内容重试，不另建 ID 重发；超过安全期限人工核查。附件支持当前研究的私有文件、当前会话路径或短文本，合计最多20 MiB。
