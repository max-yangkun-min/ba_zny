# 个人助手

未保存模型设置时，默认优先使用模型目录中的 `deepseek-4.1-flash`，思考强度沿用该模型的默认配置；不可用时沿用 BA 默认模型。管理员已保存的模型选择不会被覆盖。

Android 客户端的构建、安装、通知范围与侧载发布准备见 [Android 使用说明](android/README.md)。

本应用已迁入 BA monorepo 的 `apps/personal-agent`，后续开发在此进行。导入来源：[blade-hq/personal-agent](https://github.com/blade-hq/personal-agent/tree/2637ee4962e86720368cab934fbc4bd2c80381f9)，commit `2637ee4962e86720368cab934fbc4bd2c80381f9`（含 PA #5）；历史提交保留在源仓库，不做双向同步。迁移设计见 [spec](../../docs/specs/261012-personal-agent-monorepo/design.md)。

单用户会话的个人助手：前端 React + Vite + Tailwind，后端 TypeScript + Fastify + tRPC HTTP/SSE；仅后端通过 Blade Node SDK 接入 `https://agent.preview.bladeai.com.cn`。

## 本地运行

Node 要求见 [package.json](package.json)，容器运行版本见 [Dockerfile](Dockerfile)。

```sh
# 从 BA 仓库根目录进入现有 workspace（pnpm 10.33.0）
cd web
pnpm --filter @agent/personal-agent... install --frozen-lockfile
pnpm --filter @agent/personal-agent dev
```

打开 http://localhost:5173，点击登录会跳转到 BA 的 SDK 授权页面。浏览器仅转交一次性授权码；后端换取凭据并加密保存在 data 中，应用登录态使用 HttpOnly cookie。

本地 PA 主动建立到 BA 的 WebSocket 工具连接，BA 经该连接调用消息发布和任务工具；无需公网回调、`mcpUrl` 或开放入站端口。BA 必须包含应用工具 RPC 功能（#3511），旧预览版本不能直接接入。

本地配置从 [deploy/config.preview.json](deploy/config.preview.json) 起步；
字段、默认值和校验见 [server/config.ts](server/config.ts)。

`baUrl` 是 BA 连接位置的唯一来源：SDK 客户端、SDK 授权页地址与前端会话直达链接都用它，因此必须填浏览器和后端都能访问的 BA 根地址（不带 `/api`）。它可以指向本地或另一台机器的 BA（后端走 HTTP 即 `ws`，HTTPS 即 `wss`）；默认值以 `server/config.ts` 为准。

数据按 BA 隔离：`dataDir` 下再按 BA 的 host 分一层目录（如 `data/agent.preview.bladeai.com.cn/`、`data/localhost:8020/`），每个 BA 拥有自己独立的账号、会话、文件与加密密钥，目录内的 `endpoint` 文件记录完整地址。因此把 `baUrl` 改到另一个 BA 后，PA 在那台服务上从空白开始，需要重新登录；切回去时原 BA 的数据仍然完好，不需要手动清理。

升级时会把旧布局（数据直接放在 `dataDir` 下）搬进对应目录，账号、会话、附件与定时任务都不会丢，只有属于当前配置的 BA 的旧数据会被搬；旧的 `endpoint` 指向另一个 BA 时不动它，留给人工处理。

每个主助手/任务按自身身份注册工具来源，断线后自动重连，不重发工具动作；工具的业务 requestId 幂等保持。重置会关闭旧来源，撤销旧会话发布能力。

## 确认与选择

消息输入框支持直接粘贴剪贴板图片；上传后显示缩略图卡片，可点击预览或移除，也可以不填文字直接发送图片。聊天里的图片直接显示在同条消息的文字上方，刷新后仍显示缩略图，其他附件保留文件卡片。图片预览使用深色全屏画布，底部显示文件名，右上角可下载原图或关闭，也可按 Esc 退出。粘贴和选择文件共用附件数量、大小限制及上传失败提示，普通文本仍按原方式粘贴。

当 BA 会话产生原生 `AskUserQuestion` 时，PA 从共享 SDK 的 React19+ `questions` 入口加载官方 shadcn Questionnaire，逐题显示，支持单选、多选、自行填写、返回修改和补充说明，提交后显示只读摘要。回答始终引用原问题：仍在等待的原生问题通过 SDK 回到来源工具调用；主助手已处理其他消息时，旧问题回答作为同一会话的引用消息继续处理，不恢复过时执行。刷新、历史分页和服务重启后保留问题和回答。页面使用浅色画布、文字导航和圆角输入框，手机导航自动收为图标。

普通输入始终作为新消息，不会自动回答或引用待答问题。主助手未答问题会保留，支持先回答后出现的问题，再回头回答旧问题；从问题卡片提交或显式引用具体问题时才作为回答。发送结果未确认时显示“回答已保存，正在交给助手”，后台核对同一回答，不开放改选或重复执行。此接入不修改角色提示词或新增 Skill；主助手现有提示词仍约定使用消息工具澄清，因此不保证普通业务请求会自动触发问卷。

公开数据定义见 [SDK](../../web/packages/agent-client/src/schemas/ask-user-question.ts)，设计与验证见 [接入说明](../../docs/specs/261023-pa-ask-user-question/design.md)。旧实验确认卡片只保留已有消息的只读展示；已有执行任务提问的历史与回答仍按原来源恢复，不启用新的 worker 交互提问。

## 已实现的约定

- 每位用户仅一个主会话，普通输入和引用回复送给主智能体，运行中打断当前 main 执行并新建活动；已委派的 worker 继续运行并更新原活动；事件推送与其他主助手 instruction 同样直接 steer，消费时机由 BA 决定；worker 回执等 main 空闲后处理；仍在等待的原生提问回答恢复提问来源；主助手旧问题的后续回答携带原问题引用进入同一会话。
- 同一用户的主助手与任务共用持久化 BA 分组工作空间，不同用户独立。新建会话直接加入用户共享分组，不重绑历史会话或维护旧目录映射。
- 常规模式显示用户消息、send_user_message 发布的消息与附件，以及原生提问和回答投影，不显示署名、任务来源或 BA 普通输出。
- Debug 只读展示已暴露的对话、工具调用、结果、任务状态与错误，并提供对应 BA 会话的直达链接。BA 主侧栏筛选 default 模板，自定义 Solution 会话不会出现在该列表。
- 主智能体拥有委派、追加、停止、消息发布及 schedule_* 定时管理工具；执行对话拥有 send_user_message 和停止当前定时安排的 schedule_stop。 两种角色均提供邮件工具 get_email_identity、send_email、get_email_delivery。
- 各角色禁用 fork:Agent、workflow:run。配置层向 main 开放 AskUserQuestion，是否调用沿用现有助手策略；worker 使用 BA headless 执行，不直接提问，缺少信息时通过 submit_result 交回原因，由主助手澄清。proactive 不向用户提问，无人值守的定时任务继续遵守不提问约定。
- 主助手另有 list_push_endpoints / create_push_endpoint，可按需给出推送地址或新建一个。停用、重置、删除地址会让已接入的外部系统立刻失效，只在设置的「推送」里由用户操作，不提供对应工具。每个用户首次登录时自动得到一个「默认推送」地址；已有地址的用户不补，删除或停用后也不会被重新创建，重置助手不影响地址。
- 消息与附件发布独立于任务完成；消息不能编辑或撤回。用户可通过对话要求助手停止任务；停止请求经 BA 确认真正结束后才收尾，已发生的操作不自动撤销。界面不提供单独的停止入口。
- 任务失败只进入内部记录，不自动发布失败通知。正常 BA 终态作为 naive 任务状态，结束摘要作为内部回执返回主智能体。
- 本地工具效果与幂等回执在同一数据库事务提交，requestId 重试不重复发布或委派；外部邮件先保存不可变请求，再使用 Resend 幂等键发送。
- 用户消息、文件快照、任务、待发送队列和 Debug 记录持久化；SSE 带游标恢复。
- 消息附件、目标文件、工作成果和生成内容支持图片、Markdown、文本、PDF、音视频、CSV/TSV、Excel、DOCX、PPTX 与 SQLite 预览；表格可切换工作表，SQLite 可选表、分页和查看结构。旧版 PPT、浏览器不支持的媒体及其他格式可下载查看。Office 预览按需加载，不需要在线文档服务。
- HTML 附件在不具备同源权限的 iframe 中预览，支持内联脚本与常用 CDN 脚本（jsDelivr、Tailwind、unpkg），可缩放和翻页；禁止 API 网络请求、嵌套页面与表单提交。下载保留原文件。

## 委派交接

替换 `server/delegation.ts` 中的 `DelegationPort` 实现即可接同事的任务系统。接口是 owner 范围内的 delegate/get/append/stop；delegate/append 可携带应用附件 ID，执行前上传到该用户的共享工作空间，可直接转交共享目录中的文件路径。前端没有任务控制 API。

NaiveDelegation 为每个任务创建独立 BA 执行会话。追加指令复用该会话，完成或失败后可继续追加；停止是最终状态，取消待执行输入，禁止后续发布。worker 必须通过 BA 的 `submit_result` 提交结果，普通回复不算交付。`Engine` 按可靠投递回执关联本轮 BA 执行，消费 BA 持久化的执行终态和提交结果，不扫描聊天消息窗口；重启后由 SDK 补发执行记录恢复，并按 generation 去重投递主助手内部回执。`Engine` 承担执行、观察状态、恢复连接和投递主助手内部回执；正式实现替换时，需要一起移交这些职责。

SDK 在发送回执丢失时无法提供完全一致的发送结果。应用先查询 BA 历史与队列对账，无法确认的输入标记为 uncertain，不盲目重发，避免重复执行。BA 会话创建返回后即保存 ID；创建请求本身的回执丢失仍可能留下孤立会话，这是 naive 实现的边界。

## 智能体分工

| 角色 | 职责 | 边界 |
| --- | --- | --- |
| proactive 主动助理 | 围绕已有目标调研并直接发布已核查观察，确需处理时向 main 提出行动请求 | 不创建或修改目标，不指挥 worker，不直接联系用户 |
| main 主助手 | 理解用户要求、管理目标、协调 worker，处理用户沟通与具体工作安排 | 不承担定期探索或展示整理 |
| worker 执行助手 | 执行具体工作、验证并交付成果 | 不另行规划用户目标或调度其他任务 |

活动标题通过 `client.llm.chat.completions.create` 单次调用生成：传入本轮输入及最近上文和工具 schema，从 `record_activity_title` 工具参数读取短标题与事项判断。由 LLM 判断是否列为事项，不创建 BA 会话。

活动由平台按执行 ID 记账；有实质内容的请求和追问列为事项，标题使用陈述语气概括要处理的事情。寒暄、致谢、简单确认和结束语不单独列为事项，聊天与执行记录保留。同一句要求中的多个任务保持在同一活动，各 worker 保留自己的任务要求、description 步骤和正式结果。顶部展示 main/worker 的实时 description，结束后从持久化执行记录恢复步骤；正文使用 main 的最终输出及 worker submit_result，文件只来自本次实际发布。点击任务可在右侧查看完整要求，点击工具步骤直接查看参数和返回结果；主助手流程保留不可操作的开始与结束节点，主助手与子智能体的流程均不列出消息发布工具。没有 display，也没有额外 AI 总结。

新用户要求只中断 main，worker 不取消。worker 结果绑定原活动；main 忙时保留在待投递命令中，空闲后处理。相关 worker 结束且 main 完成收尾后，活动才显示完成。旧工作、目标摘要和时间线保留供查看，不自动重新归类或修复旧附件。

目标设定和委派只明确用户意图、期望结果和真实约束，技术清单与方案作为背景参考，保留探索新能力和新路径的空间。

## 长期目标与主动关注

在侧栏「目标」查看当前目标，点击「添加目标」先阅读聊天创建说明，点击「开始吧」进入聊天完善目标，也可直接在聊天里设定；可勾选列表左侧方框直接完成目标，在「已完成」中取消勾选可恢复关注；点击标题仍查看详情，状态变更记录为用户操作。也可通过主助手修改、暂停、完成、归档或恢复。目标由主助手管理，创建后由旁路 proactive 按主动关注机制持续调研、记录更新并推动进展，确需处理时才请求 main 行动；main 无需为跟进目标另设定时任务，用户明确要求具体时间或频率的独立工作仍使用定时安排。每个目标保留变更时间线及已有业务进展。保留 proactive 直接记录的观察和 actionId 关联行动的真实结果回流，main 用 goal_action_resolve 提交业务结论与现状更新。移除的只是 display 对普通工作的额外整理；没有历史摘要时显示目标说明。点击目标打开左三右七详情，长说明可展开，成果用现有弹窗预览，动态按时间分页；不添加搜索、聊天框或动态筛选。目标是长期方向，不会自动拆成任务。目标工具通过 lazy 搜索和调用按需提供，消息等现有工具仍直接提供。

最近七天发过用户消息，并且有进行中目标时，PA 默认每两小时唤醒一次独立主动助理会话；首次符合条件后等待一个间隔。没有进行中目标时，新消息不会单独唤醒主动助理。间隔由管理员在设置 → 通用 → 主动关注统一调整。所有用户统一按上海时间（Asia/Shanghai）运行；用户可配置免打扰（默认 00:00–08:00），无需浏览器先提供偏好，既有免打扰起止时间保持不变。夜间跳过，恢复后只进行一次新的检查，不积攒补跑。没有新消息也应围绕目标主动搜索资料、查询相关新闻或仓库变化，核查后没有值得推进的新事实才静默。上一轮未结束时不重复唤醒，停机错过的周期不补跑。登录、页面轮询、助手输出和后台任务都不延长用户活跃期。明确安排的定时任务照常独立执行。

目标详情展示当前结论、下一步与等待事项，可查看相关行动的任务、结果和处理记录。main 与 proactive 用 goal_check 保存实际检查后的续接依据；没有新事实时不新增动态或例行通知。目标材料按最久未检查优先提供，检查位置与结论保存在目标账本，重启后继续；goal_list 可分页读取其余目标。

主动助理只收到目标与新增交互的有界预览，不注入正在处理的工作；按需读取原文、使用通用工具和连接器，直接沉淀有价值的观察；真正需要处理时向主助手请求行动，用户沟通和任务安排仍由主助手负责。没有价值时不通知。重置助手同时清除目标、观察、行动关联、主动检查记录和对应会话。

内部行动请求通过 Context 附件携带 actionId 及用途提示，不显示为用户消息。main 在 delegate_task / append_task 中显式传入，PA 按 taskId + generation 保存真实执行结果；未关联的新工作不会自动归到最近行动。main 使用 goal_action_resolve 提交不采纳、待补充或最终结论；goal_actions 可查询处理记录。不采纳仅留内部记录；执行完成但尚无业务结论时如实展示待确认，不自动宣称目标达成。目标暂停/归档不丢弃已有任务随后返回的结果。

主助手定期整理上下文：每两小时检查一次已有会话，空闲且没有待处理输入、上下文超过阈值时自动压缩。主助手新输入通过可靠 steer 交给 BA，压缩期间由 BA 保留并决定消费时机；会话不会更换。阈值与周期见 [Engine 定义](server/engine.ts)，取舍见 [空闲压缩设计](../../docs/specs/261029-pa-idle-compaction/design.md)。

## 部署

预览：`https://pa.preview.bladeai.com.cn`，机器 `ssh preview-app`（用户口述 previewapp，本地别名带连字符），旧单仓部署目录 `/opt/personal-agent`，端口 3100。

```sh
cd apps/personal-agent
cp deploy/config.preview.json config.local.json
mkdir -p data
# 容器 node 用户 uid=1000，需要可写的 data 目录
docker compose -f deploy/compose.yaml up -d --build
```

preview-router 的固定服务映射添加 `pa 3100`。`deploy/install-route.py` 仅补该映射且保存旧配置备份；变更后先 nginx -t，再 reload。TLS、请求头转发与 SSE 代理复用现有入口。

Compose 从 BA 仓库根目录构建 `apps/personal-agent/Dockerfile`，仅交付 PA 服务与同 checkout 的 SDK；BA 服务独立升级。手工构建：`docker build -f apps/personal-agent/Dockerfile -t personal-agent:local .`（仓库根目录）。

已有部署迁移到新 checkout 时，将原 `data/` 和 `config.local.json` 保留在新的 `apps/personal-agent/` 下，或调整 Compose 的 bind mount 指向原路径；不要在空数据目录启动后误以为记录丢失。本 PR 只迁移代码，没有执行线上数据搬迁或部署。

数据库使用单实例 SQLite WAL，无额外环境变量。扩展多实例前需迁移数据库并增加分布式执行租约。备份整个 data（数据库、文件、加密 key）；丢失 key 将无法恢复登录凭据。

```sh
# 在仓库 web/ 目录
pnpm --filter @agent/personal-agent... build
pnpm --filter @agent/personal-agent test
# 独立产物放在仓库外；先完成上面的 SDK/PA 构建
pnpm --filter @agent/personal-agent package:production /tmp/personal-agent-production
cd /tmp/personal-agent-production
node dist/server/index.js
```

目标多轮续接的跨语言组合检查（先完成上述依赖安装，在仓库根目录执行）：

```bash
(cd ba && BLADE_PA_CYCLE_TEST=1 go test ./internal/server -run '^TestPersonalAgentGoalCycle$' -count=1 -v)
```

该检查控制模型与输入队列适配，使用真实 PA SQLite、SDK ToolProvider、BA 应用工具准入、Redis claims、Go runner 和持久 run_end；覆盖单任务跨检查点、结果续接、静默等待、正文/附件交付与后续用户输入。它不覆盖公开 Socket 输入、真实沙盒命令、线上模型的自主判断及真实目标的长期观察，不替代 #4132 的完整验收。

测试覆盖用户回复路由、时间线隔离、工具幂等、权限、任务追加/停止、登录回调校验、文件交付与重启恢复。BA SDK 使用 `workspace:*` 直接连接 `web/packages/agent-client`，不再维护 vendor 压缩包。生产打包通过 pnpm deploy 的独立 lockfile 路径执行，不使用 legacy 的源工作区 bin 路径；输出目录会先解析真实路径，支持 macOS 的 `/tmp` 符号链接。仅在独立产物内将 SDK exports 切换到已构建的 dist JavaScript。

## 重置助手

设置 → 重置助手 → 确认重置。清空当前账号在 PA 的消息、附件、任务、待发送输入和 Debug 记录，撤销旧会话的 MCP 权限并尝试取消待执行输入、停止旧会话，使用当前方案创建新的 BA 主会话。登录状态和其他用户数据不变；旧 BA 会话及历史目录仍由 BA 保留；同一用户的共享工作空间继续复用，重置不会删除其中的文件。若 BA 暂时不可用，清空仍然生效，页面会提示新会话创建失败，发送消息可重试连接。

## 方案配置同步

方案配置通过 BA 的沙盒配置 GET/PATCH 接口确认并更新。

PA 维护 `pa-20261013-rpc-1` 发布标识，并将完整 solution 目录（含随方案技能）、角色、MCP 地址/凭据/工具白名单及运行设置计算为目标版本，不增加部署环境变量。新建与升级使用相同配置。未来主动回退到曾应用的配置时须修改代码中的发布标识，BA 会拒绝已被覆盖的旧版本 ID。

服务启动后主动检查所有已有主助手，空闲主助手也随发版升级。worker 新建时使用当前配置，运行中的旧 worker 保持本轮配置；追加指令复用原 BA 会话并在投递前同步。成功查询到同版本后本进程复用确认结果；重启重新查询 BA 的有效版本，不依赖本地成功标记。

升级带 `expected_revision`，忙碌、压缩和交接竞态由 BA 原子拒绝；PA 每 3 秒重新查询并重试，不停止当前轮。升级失败继续观察会话，新增业务输入保持 pending，不因升级重发消息或委派任务。提交成功但响应丢失时，下一次查询确认目标版本，避免再次提交。临时 solution asset 在请求结束后释放。

Debug 的 `configuration_applied` 记录确认版本，`configuration_error` 记录版本、失败阶段与 HTTP 状态；不保存可能带有 MCP 凭据的远端错误正文。配置同步不重建会话，不改 PA 时间线、任务关联和文件；BA 接口负责原子替换配置并保留 ID、历史、摘要及用户工作区。

本地回归覆盖并发/重复同步、重启、忙碌与 409 竞态、校验失败、升级回执丢失，以及 worker 追加失败后只投递一次；消息发布/委派继续由已有 MCP 幂等测试验证。真实 BA 升级后的模型上下文与工具授权由 BA #3481 验收；PA #5 未部署预览或对用户会话做升级。


## 独立镜像发布

PA 与 BA 独立发布，镜像携带同一源码提交的 workspace SDK。完整规则见根 [release Skill](../../.claude/skills/release/SKILL.md)，
可用输入与镜像目标以
[personal-agent-image-release.yml](../../.github/workflows/personal-agent-image-release.yml) 为准。

活动详情中的子智能体展示对应任务的最新有效工具说明，并随实时快照更新；暂无工具说明时展示任务状态。

工具详情复用 SDK 的命令、文件、搜索与结果展示组件；计划显示为清单，提问详情直接展示问题、单选/多选提示与选项说明（回答在聊天提问卡片完成），其他工具按字段展示调用内容和执行结果。`submit_result` 的正文支持 Markdown，未完成原因单独显示。原始参数与结果可展开查看，详情组件在点击后加载。展示边界见[设计说明](../../docs/specs/261028-pa-builtin-tools/design.md)。

## 应用工具 RPC（2026-10-13）

PA 不再提供 `/api/mcp` HTTP 路由，也不读取 `mcpUrl`。来源地址为 `blade-rpc://<PA conversation ID>`；来源凭据、会话/历史和 SQLite 数据继续保留。启动后先注册出站连接再创建/同步 BA 会话；已有会话通过配置同步更新来源，不重建或重发业务动作。第三方 HTTP MCP provider 继续由 BA 直接连接。

PA 尚未上线，本期不做旧 HTTP 回调任务的向前兼容；HTTP MCP 入口直接删除。使用新通道需 BA 同时包含本功能。当前工作不包含预览部署、发版或数据搬迁。

定时任务由 PA 保存与调度，通过 BA 的通用沙盒执行 API 检查脚本。可省略检查脚本以到点直接执行；提供脚本时，仅成功且 stdout 单独一行输出 `SKIPP_THIS_RUN` 才静默，其余创建普通 PA worker 并向用户时间线交付。退出码不再表示是否跳过，stderr 中的标记不生效。创建七天到期、最密10 分钟，允许重叠；停止只影响未来触发。重置助手同时清除本用户的定时安排和记录。
## 助手发邮件

设置 → 助手邮箱：管理员填写具有 Full access 权限的 Resend API key 并启用发送。发信域名固定为 `agent-mail.bladeai.site`，需提前在 Resend 验证 DNS。普通用户只能查看自己的固定发件地址和启用状态。地址由 PA 分配，主助手与任务共用，重置对话保留；不接收回复。共享配置属于当前 PA 部署，不复用 BA Hub 插件的组织配置。

邮件 MCP 模块在 PA 服务端执行，不向 BA/沙盒传递 key。工具接受收件人、主题、正文、可选 HTML 和附件，发件身份按当前可信会话确定；支持当前用户的文件 ID、当前会话工作空间路径和短文本内容。平台统一追加已约定的 bladeai.com.cn 声明。发送授权规则放在 solution 的 email Skill，不增加审批状态机。

`send_email` 的 requestId 在同一用户范围内唯一，网络失败以原 ID 和参数重试。正文、附件和发送凭据先加密冻结，已获得服务商回执不再发送；服务重启后仍复用原幂等键。服务商明确拒绝且没有先前未知尝试时，记录 rejected，修正配置后原 ID 可使用新凭据重试；已有未知结果时不因后续拒绝更换幂等键。无回执请求满 23 小时后禁止再次提交，需人工核查，以避开 Resend 的 24 小时幂等到期。状态查询使用管理员当前密钥，允许补齐查询权限后查询既有邮件；仅 Sending access 不能查询。`get_email_delivery` 的 delivered 只代表收件服务器接受，不保证进入收件箱或已读。首期不自动在后台重试，也不自动向用户广播每次发送状态。

## 连接器与任务浏览器

QQ 与网易邮箱在设置或对话授权卡片中直接填写「邮箱地址」「授权码」，无需跳转网页。QQ 授权码在设置→账号→开启 IMAP/SMTP 服务后生成；网易在设置→POP3/SMTP/IMAP→开启并获取。提交后由邮箱服务验证并保存，PA 与 BA 仅透传，不写入聊天、日志或本地配置。成功后显示邮箱地址，再按需接入助手消息；暂停的推送须手动恢复。

设置 → 连接器可查看当前 BA 账号的连接器。飞书账号、应用权限、本人授权和凭据由 SuperWork 管理，BA 使用当前用户 PAT 调用其 MCP；页面按能力展示权限、限制、审批待办和排查编号，初次连接按飞书平台默认模板和官方 CLI 推荐清单申请，可先关联应用、再扫码确认本人授权；未开通项目分别显示企业侧应用权限和本人授权情况，后续按实际操作补充。消息仍由机器人发送。取消补充授权保留已开通能力，完成授权与接入 PA 回复分别操作。

飞书的“停用 BA 连接”仅停止 BA 使用，不删除 SuperWork 账号或暂停消息订阅。机器人接收能力可用后可独立接入 PA，绑定使用当前用户专用推送地址；PA 地址未配置或订阅失败不影响已保存的飞书授权。停止接收需在 SuperWork 暂停订阅。其他连接器继续使用各自的表单或网页认证流程。新生成的连接器仍需用户在设置中正式连接。

主助手或任务实际打开网页后，聊天中会出现持久化的浏览器卡片。打开预览可在右侧查看同一个执行会话的实时浏览器，展开画面，点击“控制浏览器”完成扫码或输入，再“结束控制”交回助手。不会新开另一个浏览器会话，也不把 BA 凭据发到前端。

本功能从独立 PA 仓库 #6/#8（a89d61aa542b4c362116eb5ad91b5e34335a4b9c）同步，保留主仓现有的应用工具 RPC、工作动态、产物、邮件与定时任务。后续统一在本目录开发和构建。

## Windows 桌面客户端

`desktop/` 是连接**已部署 PA 服务**的独立 Windows x64 客户端，保留本应用聊天 UI；本机不运行 PA 服务、不保存 PA 云端业务数据库。与 Blade 客户端使用独立安装目录、cookie 与设置。服务端也需更新到包含 `/api/desktop/config` 与 `/api/desktop/pair` 的版本。

桌面登录在系统默认浏览器完成，授权后通过本机回调返回客户端，客户端独立保存登录态；登录等待期间可取消并重试。

安装 `Personal-Agent-<版本>-x64-Setup.exe` 后客户端直接打开默认 PA 服务页面；首次登录 Blade 账号后自动完成本机配对，无需点击连接、复制命令或密钥。默认自动检查并下载更新，首次运行时默认注册 Windows 登录启动；登录 Windows 后客户端只在托盘后台运行，不打断当前工作。

在「客户端设置」中仍可修改 PA 服务地址、暂停本机连接，或关闭自动更新、自动连接和开机启动；这些偏好会保留。关闭窗口只收起界面；从托盘选择「退出」才退出客户端并停止其托管连接。

Windows 默认在后台检查并下载安装包，下载完成后在左侧竖栏突出“更新”入口，不主动弹窗。点击竖栏更新或设置页安装按钮后才询问是否立即更新，提示助手、聊天记录和已有工作原样保留，并说明本机连接会短暂断开。选择“稍后”、关闭提示或正常退出都不会安装；下载包保留，下次根据官方版本信息复核大小与 SHA256，匹配时直接复用。只有确认“立即更新”才退出客户端并启动安装程序。

Windows 客户端在后台或收起到托盘时，收到新的助手消息会闪烁任务栏图标，托盘图标每半秒交替显示与隐藏，不显示红点；打开主窗口后停止闪烁并恢复原图标。首次加载的历史、自己发送的消息和普通执行状态不触发提醒，不弹系统通知或抢占焦点。

输入区不显示“操作位置”选择器、电脑操作示例按钮或停止按钮。消息自动携带来源电脑，未由调用方显式指定操作位置时，助手结合用户自然语言判断目标；电脑目录暂时不可用也不阻断普通聊天。电脑操作仍会反馈进展。

消息通过公开 SDK 的 snapshot Context 附件携带来源，委派和追加沿实际调用来源命令继承。调用方显式传入可选 `operationTarget` 时，PA 在当前账号电脑目录核实目标，与消息同事务保存目标快照；发送重试不能改变已接受消息的位置，离线或未核实时不改选其他电脑。普通客户端不自动提交显式目标，不把沙盒应用当作 Windows 本机应用；智能体运行位置仍固定在沙盒。设计见 [操作位置](../../docs/specs/261029-pa-operation-target/design.md)。

“设置 → 浏览器”沿用 Blade Agent 的插件流程：登录后静默准备官方插件，分别显示文件准备情况与当前账号真实连接状态；文件就绪不表示浏览器已连接，检查失败也不保留旧的绿色确认。已知连接构建与本地不同才提示重新加载。Windows 提供复制目录、打开目录与 Chrome/Edge 扩展管理页入口。连接后收起首次安装步骤，准备目录与 Blade 桌面独立；切换服务器需在插件设置中改地址并重新登录，不覆盖已有插件登录状态。实现决策见 [Windows 三阶段体验](../../docs/specs/261029-pa-windows-experience/design.md)。

退出 PA 登录或切换账号/服务时清理本机配对。独立 CLI 启动的连接不会被接管；客户端提示冲突时，先手动关闭独立连接再重试。卸载删除程序和开机启动项，保留用户设置及文件，不删除云端数据。

构建（仓库 `web/`）：

```sh
pnpm --filter @agent/personal-agent-desktop... install --frozen-lockfile
pnpm --filter @agent/personal-agent-desktop test
pnpm --filter @agent/personal-agent-desktop build
# 先从同一 checkout 构建 Windows daemon；或设置 BLADE_DAEMON_BIN 指向它
# 在 builtin/clis/blade-cli 目录：CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -o dist/blade.exe .
pnpm --filter @agent/personal-agent-desktop run pack
```

产物在 `desktop/release/`；`desktop-windows` workflow 生成两个独立版本的 Windows 包及可发布 bundle。PA Windows 版本维护在 `desktop/package.json`，每 6 小时从 `https://dl.bladeai.com.cn/api/pa/windows-x64/latest.json` 检查一次，后台下载并校验大小与 SHA-256 后在左栏提示，点击并确认才安装。发布步骤见[客户端分发](../../scripts/client-distribution/README.md)。当前为未签名内部试用包，Windows 真机验收继续见[验收记录](../../docs/specs/261022-personal-agent-windows/tasks.md)。

### macOS ARM64 签名试用包

在 Apple Silicon Mac 的已登录桌面会话中，从同一 checkout 构建 daemon：

```sh
# builtin/clis/blade-cli/，保留 CoreGraphics 窗口能力
CGO_ENABLED=1 GOOS=darwin GOARCH=arm64 go build -trimpath -ldflags '-s -w' -o dist/blade .
# 仓库 web/
pnpm --filter @agent/personal-agent-desktop run pack --mac
pnpm --filter @agent/desktop run pack --mac
```

`pack --mac` 要求钥匙串中存在可用 Developer ID，签名 Electron、Helper、内置 daemon 和 DMG；无有效身份则失败。产物分别在各产品的 `release/`。当前 macOS 试用包不提供开机启动和安装包自动更新，通过[中央下载页](https://dl.bladeai.com.cn/)手动下载安装；公证状态以实际验证为准。后台会话可能看不到交互终端可用的身份，排查与边界见[签名说明](../../docs/specs/261027-desktop-macos-signing/design.md)。

桌面图标统一来自 PA 的 `public/avatars/idle.png`。更换头像后，在 `desktop/` 运行 `uv run --no-project --with pillow python scripts/generate-icon.py` 更新已提交的多尺寸 Windows ICO，再构建客户端。安装包、卸载程序、应用与托盘使用同一 PA 图标；保留 EXE 图标和产品信息写入，仅关闭代码签名。


飞书账号已有连接时，`request_connector_connection` 只复用当前任务与当前连接的系统补授权卡片；没有明确补授权要求则返回 `already_connected` 和排查提示，不发布普通连接卡片。首次连接仍可以发卡。助手应依据原操作错误与 `platform_diagnostic` 解释阻塞原因，不能把成员不可见、参数错误或未知错误描述为需要重新扫码。

飞书消息搜索可以部分成功：保留消息编号，同时经 BA 传递正文读取的权威补授权要求。PA 沿同一授权卡片链路落卡、核验和恢复原活动。用户需要正文时，助手按任务给 `messages_search` 提供 `chat_type=p2p` 或 `group`；没有卡片不能推断为只能去设置手动勾选。该参数只选择正文读取类型，不证明关键词搜索结果属于特定两人的会话。

“通用 → 关于”显示 PA 的构建版本。镜像发布流程将发布版本通过 Docker build argument `PA_VERSION` 注入前端；本地构建默认显示 package.json 版本并标注“开发版”。手工构建发布镜像时使用 `--build-arg PA_VERSION=<发布版本>`。

“设置 → 设备”展示当前 Blade 账号已连接的电脑与手机，按在线/离线分组，离线设备显示最后连接时间。页面打开时每 10 秒更新，切走后停止；在线状态来自 BA，不代表当前会话已授权或手机 ADB 已就绪。

源码挂载调试时，构建会保留旧 hash 资源，避免已打开页面的懒加载文件因下一次构建被删除。`dist/web` 清理应在停止服务后进行，再完整构建；HTML 入口不缓存，刷新即可使用最新版本。缺失静态资源返回 404，不返回页面 HTML。

## 自定义工作界面

从右上角固定的「切换 Mod」选择工作界面，也可以直接告诉助手希望怎样安排界面。对话、输入、文件列表与预览、浏览器、活动及业务组件可以共同组成布局；不是固定聊天外壳上再加一块面板。

「调整界面」可拖动分隔线、移动/隐藏面板或找回窗口；「更多」集中管理版本、复制、归档和团队共享。用户可以隐藏默认工具条、聊天和输入，保留自己的业务界面。右上角「切换 Mod」始终由平台提供，选择「默认助手」即可关闭所有 Mod 并回到日常对话，不删除数据、不停止任务，也不需要命令行。

开发方式见 [Mod 开发技能](solution/skills/mod-development/SKILL.md)；布局契约以 [共享定义](shared/mod-layout.ts) 为准。布局和代码恢复不撤销已经发生的业务操作。

精品业务样板与安装方式见 [合同审阅、项目交付和活动预算](examples/showcase/README.md)。样板使用真实 PA 对话与持久业务动作，数据明确标注为模拟。

用户在组织语境的对话里描述要创建或修改的业务界面，不进入组件创建页。助手可发现组织、发布固定版本、安装组织已有界面；组织权限由平台核验，未明确共享的数据不随模板流转。
