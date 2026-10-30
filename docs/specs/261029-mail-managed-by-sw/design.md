# 邮箱连接器迁到 SW 托管

本文记录设计与分期交付边界。调研基线：BA `7fda2c3e9265`，SW `5dd2f8215f62`（2026-10-29 本地检出）；未核验线上部署、真实邮箱授权与收发。本文取代[原邮箱设计](../261027-mail-connectors/design.md)中凭据归属、执行位置和不做持续收件的决定，其余邮件操作语义继续保留。

## 问题与已定边界

BA 邮箱目前在沙盒里按需运行，无法在不唤醒沙盒的前提下接收新邮件。飞书已由 SW 持续接收并向 PA 投递，但 BA 的托管准入、附件与 PA 的推送绑定仍带有飞书专属假设。

以下是产品已定决策，不再比较其必要性：

- 收件箱型连接器的持续接收、轮询、事件持久化和投递由 SW 在沙盒外完成；有新事件才唤醒 PA。飞书、邮箱按此边界交付，未来 GitHub/Slack 沿用。
- 资源型和用户自建连接器只按需访问；用户主动要求的监控走 PA 定时任务。主动助理只消费推送，不成为事件源。PA 不增加邮件轮询。
- 邮箱采用方案 B：授权码仅存 SW，搜索、读取、发送、附件及修改也全部由 SW 执行。离线部署不接入 SW 邮箱，不建设离线替代链路。
- 保留 QQ 邮箱、网易邮箱两个品牌入口；共用 SW 邮件实现。保持每用户每品牌一个有效账号、两品牌可并存，以及现有支持域名和固定 TLS 服务器，不增加自定义服务器或 POP3 选项。
- 群发类邮件合并定期摘要，其余实时推送；分批不丢弃。PA 按托管连接通用接入，邮箱不增加专属推送分支。
- 首次连接只从连接时刻开始，不推历史邮件；暂停推送或 SW 中断后恢复，积压邮件合并为一条补收摘要，超过事件上限则分片，不逐封唤醒；全部邮件仍可查询。
- 持续接收只监听 INBOX；按需工具仍支持全部文件夹，MOVE 出 INBOX 后不再通知。
- 同一邮箱允许多个 Blade 用户各自连接、各自推送，不做全局独占。
- 不兼容旧 BA 邮箱连接：清理旧配置，用户重新连接；不导入授权码，不双写、不双跑。

## 当前实现与不能直接复用的部分

| 已核实事实 | 代码出处及设计影响 |
| --- | --- |
| `authorization` 只有 `device`、`browser`；HTTP MCP 只对 `device` 放行，包加载再限制为内置飞书 | [契约](../../../ba/internal/host/sessionmcp/connector_contract.go)、[包加载](../../../ba/internal/host/sessionmcp/local_connectors.go)。邮箱不能只改 JSON；现有 `browser` 实际进入沙盒浏览器，也不是外部托管表单。 |
| 飞书的远程地址、PAT、`connection_id` 来自 BA 服务端绑定；模型不能覆盖连接参数，也不能回写托管状态 | [准入](../../../ba/internal/server/managed_feishu.go)、[路由](../../../ba/internal/host/feishu/broker.go)、[固定参数](../../../ba/internal/host/sessionmcp/dispatcher.go)、[状态处理](../../../ba/internal/host/sessionmcp/connector_result.go)。必须整体推广这些边界，不能只扩大 HTTP 白名单。 |
| BA 邮件能力由公共 Python 源物化到两个包，当前授权码经私有 `_meta` 注入 | [运行时及工具 schema](../../../builtin/connector_runtime/mail.py)、[同步脚本](../../../scripts/sync_mail_connectors.py)、[协议测试](../../../tests/test_mail_connectors.py)。这些是迁移验收基准，不照搬进 SW 子进程。 |
| SW 旧邮件实现只有有限收信、文本回复、已读查询，单封上限 10 MiB；不保留附件字节及群发分类所需的完整邮件头 | [旧适配器](../../../../super-work/internal/connectors/mail.go)。不能直接当作完整托管邮箱。旧 core 账号接口仍属工作区模型，但当前 server 已按用户建立 core，不能据此认定所有线上邮箱共用一个全局身份，见[用户隔离](../../../../super-work/internal/server/auth.go)。 |
| SW 的 `/v1/connections` 和 `/mcp` 当前都直接调用飞书服务 | [服务注册](../../../../super-work/internal/server/feishu.go)。管理入口需要按连接 provider 分派；邮件工具与飞书工具同名但 schema 不同。 |
| SW artifact 与 BA 桥接都要求 `app_id`，默认 20 MiB；BA 下载会替换目标，文件授权仅接受工作区相对路径并生成输出目录 | [SW artifact](../../../../super-work/internal/feishu/file_artifacts.go)、[BA 桥接](../../../ba/internal/server/managed_artifact_files.go)、[文件授权](../../../ba/internal/server/plugin_files.go)、[文件写入原语](../../../ba/internal/host/workspace/write.go)。邮箱无飞书应用身份；下载沿用工作区落盘语义，重名时自动换名，保证不覆盖。 |
| PA 当前按飞书常量查询授权，要求事件 `platform=feishu` 且 `app_id` 相同；存储层也写死品牌 | [状态校验](../../../apps/personal-agent/server/managed-push.ts)、[接收](../../../apps/personal-agent/server/push.ts)、[绑定路由](../../../apps/personal-agent/server/router.ts)、[存储](../../../apps/personal-agent/server/store.ts)。需要从托管连接身份统一贯通。 |

## 认证与寻址

### 选择：SW 自有页面收集授权码

采用正常浏览器打开 SW 连接页面，复用 SW 的 Blade SSO。页面直接向同源 SW 提交邮箱地址和客户端授权码；不经过 PA/BA 表单、模型、聊天历史、沙盒浏览器或 MCP 参数。不增加一次性凭据转交通道。

1. 用户在 BA/PA 选择品牌。BA 用服务端当前用户 PAT 调用 SW `POST /v1/connections`，输入 `provider:"qq-mail"|"netease-mail"`；SW 只从认证后的 issuer/subject 确定归属。
2. SW 返回无凭据 View，含 `provider/connection_id/phase/connected/label/authorization_url/subscription_state` 和公开 `reference_scope`。连接页形如 `/connections/{id}/authorize`，地址由现有 `SUPERWORK_PUBLIC_URL` 生成；URL 中只有资源标识，不带 PAT、授权码或可代替登录的令牌。
3. 用户在自己浏览器打开页面。SW 检查 SSO 用户确实拥有此连接；无会话时走现有 SSO 登录，账号不一致返回不可访问，不能按 URL 中的 owner 切换身份。表单提交到新增 `POST /v1/connections/{id}/credentials`，采用现有同源检查并校验 CSRF；不提供跨域凭据表单接口。
4. SW 验证品牌域名、TLS IMAP 收件箱和 SMTP 登录；网易保留 IMAP ID。全部成功才将授权码加密保存并报告就绪。错误只返回脱敏原因，临时断网不等同授权失效；失败不覆盖既有有效连接。复用[飞书加密存储](../../../../super-work/internal/feishu/store.go)的用户归属绑定与密钥丢失处理，邮件不写入旧工作区明文配置。
5. 用户返回 BA/PA 点击核验；通过服务端 View/check 确认结果，再显式启用 BA。页面展示期间可以短时查询授权状态，关闭后停止；这不是收件轮询，也不启动沙盒。PA 在自己的服务端生成此连接专用推送地址并绑定 SW；暂停状态不会被自动恢复。
6. BA 仅保存连接标识、公开账号标签、启用意图和访问 SW 的用户 PAT；PAT 沿用现有服务端加密保存与 subject 校验，不进入浏览器或模型。授权码只在 SW 接收请求及协议调用期间短暂解密，不出现在 View、审计、日志、Hook、工具结果或 artifact 中。

SW 按用户和品牌保证唯一有效连接。重新连接采用新连接实例，验证成功才替换旧实例；BA 显式核验并启用新 `connection_id`。旧引用不能自动套到新账号；取消或失败保留原有效连接。授权码更新也应使旧邮件引用失效，保持 BA 现有语义。停用 BA、暂停推送、真正删除 SW 连接仍是三个动作；删除才停止接收、清除对应凭据并终止旧投递，历史与脱敏审计按 SW 生命周期保留。

### 必要的最小契约扩展

- 新增 `authorization:{type:"managed",url:""}`，表示认证由部署绑定的 SW 管理；飞书现有 `device` 表示方式保留，共用托管基础能力。`browser` 的既有沙盒语义不变，不把授权码表单假称为扫码。
- BA 使用服务端内置注册表识别飞书及两个邮箱品牌，注册 provider、MCP 路径、公开身份规则和文件限额。`managed` 与 `device` 的远程准入都要求内置来源且在注册表内；用户包不能靠声明该类型获得部署地址、PAT 或特权网络访问。JSON 不接受任意托管 URL。
- 将单值 `ManagedConnector` 和飞书 broker 的连接读写、状态保护、准入、固定参数注入、文件桥接推广为按连接器查找。飞书权限与应用注册逻辑保留在飞书领域，不能让邮箱经过机器人能力检查。扩展 SDK 的授权类型与共享连接 UI，再由 Web/PA 消费。
- SW View 新增 `push_identity`：服务端确认的推送身份键值集合。飞书为 `{platform:"feishu",connection_id,app_id}`，邮箱为 `{platform:"email",connection_id}`；platform/connection_id 必须非空，PA 只接受受支持的身份字段并逐项核对，不按品牌写条件。邮箱 `reference_scope` 为 `{connection_id}`，飞书继续 `{connection_id,app_id}`；owner 隔离始终由认证保证，不靠 scope 自报。
- 邮件引用绑定 owner、连接、账号、文件夹、UIDVALIDITY、UID及凭据修订；使用 SW 私有签名或等价不可伪造引用。操作时重新验证，不拿 Message-ID 作为唯一 IMAP 定位依据。artifact 使用同一来源作用域，不能伪造 `app_id` 来绕过现有检查。
- URL 来自服务端信任的 SW 配置；SDK/共享 UI 增加托管页面入口和链接校验，不能直接放宽[飞书二维码链接校验](../../../web/packages/agent-react/src/components/DeviceConnection.tsx)到任意地址。UI 使用“前往连接邮箱”“返回后核验”等业务文案。

### 同机、跨机和浏览器地址

[飞书 mcp.json](../../../builtin/connectors/feishu/mcp.json) 的 `http://127.0.0.1:5130/mcp` 只是包内声明；真正执行时，[服务启动装配](../../../ba/internal/server/server.go)读取 `BLADE_SERVICE_SUPERWORK_URL`，broker 的 `Routing()` 返回该地址加 `/mcp`，准入替换原 URL 并标记部署端点。不是通过沙盒内 `127.0.0.1` 访问 SW；未配地址会失败，不自动发现另一台机器。

邮箱沿用同一个部署配置，实际 MCP 路径选 `/mcp/mail`，两个品牌共用，以免与飞书的 `messages_search/message_send` 等同名工具发生 schema 冲突。不改现有飞书 `/mcp`。

| 链路 | 配置与验证 |
| --- | --- |
| BA 服务端 → SW | `BLADE_SERVICE_SUPERWORK_URL` 填 BA 所在主机/容器可达的 SW 地址；同 Docker 网络可用服务名，跨机用可达域名及 HTTPS。容器回环地址只指向自身。 |
| 用户浏览器 → SW | 沿用 `SUPERWORK_PUBLIC_URL`，供页面及 SSO 回调使用；不能直接把内部服务名作为授权链接。 |
| SW → PA | 使用 PA 现有 `publicUrl` 生成的 `/api/push/:token`，必须从 SW 可达；推送令牌沿用 SW 私有目标凭据存储。 |

[SW Compose](../../../../super-work/deploy/docker/compose.yaml)默认仅发布宿主回环端口；跨机需沿用[部署文档](../../../../super-work/deploy/docker/README.md)配置反向代理或绑定地址，不是填写 BA 变量就自动开放端口。两端信任同一 Blade OAuth，MCP 每次在线核验用户 PAT，拒绝网页令牌；邮件新增入口保持[现有 MCP 鉴权](../../../../super-work/internal/server/feishu.go)的相同边界。具体线上地址尚未核实，不在文档写死某台主机。

## SW 邮件 MCP 契约（拟新增）

### 公共约定

以下工具均属于 `/mcp/mail`，都需要 `connection_id`，由 BA 按当前用户连接固定注入并从模型 schema 隐去。除连接查询、无目标搜索、文件夹列表外，引用型操作须携带原结果的 `reference_scope`；禁止替旧标识补当前来源。SW 每次验证归属与连接状态，不接受调用方指定 owner、密码、服务器、任意远程 URL 或 SW 主机路径。

返回统一为 `{ok,outcome,data?,error?,trace_id,reference_scope}`；`outcome=success|failed|partial|unknown`，失败设置 MCP `isError`。`error={code,message,retryable,trace_id,...}`，仅明确授权拒绝返回 `AUTH_REQUIRED`；失败不泄漏协议凭据、SMTP 原始文本或 Bcc。下表字段置于 `data`，未标可选的参数必填；范围沿用[现有工具定义及实现](../../../builtin/connector_runtime/mail.py)。

| 工具 | 参数（省略公共参数） | 返回与关键语义 |
| --- | --- | --- |
| `connection_connect` / `connection_verify` | 无 | `status,account:{label},capabilities:{move}`；只检查 SW 已收集的凭据，IMAP INBOX 与 SMTP 均可用才 connected；未就绪提示去连接页面，不接收授权码。 |
| `connection_disconnect` | 无 | `status:"disconnected"`；只作连接管理生命周期工具，不向普通业务工具开放。真正删除由 SW 断开接口执行；BA“停用”只改本地启用状态，不调用它。 |
| `folders_list` | 无 | `folders:[{folder,flags,selectable}]`；支持中文 modified UTF-7，后续使用返回的 folder。 |
| `messages_search` | 可选 `folder=INBOX,keyword,sender,subject,message_id_header,since,before,unread_only,limit=10,offset=0` | `messages:[{id,from,to,cc,subject,date,message_id,read}],total,next_offset`；新到旧、按 UID 降序；limit 1–50，offset 0–100000；日期 YYYY-MM-DD，since 包含、before 不包含。关键词/发件人/主题上限各 200，Message-ID 上限 998；条件按 AND，中文须正确进行协议字面量编码，不靠本地缓存替代服务器搜索。 |
| `message_get` | `id` | `id`、同上摘要字段、`body,body_type,body_truncated,attachments:[{index,filename,content_type,size}]`；正文最多 50000 字符，优先纯文本，再 HTML；读取不设置已读；eml 作为一个附件，不展开原邮件附件为顶层条目。 |
| `attachment_download` | `id,attachment`（从 0 起的序号） | `artifact_id,name,size,sha256,content_type,expires_at,download_path`；原 `destination` 改由 BA 文件授权参数 `files.write` 指定，不发送到 SW；字节经私有 artifact 返回，BA 落盘成功后额外返回沙盒路径和大小。 |
| `attachment_upload`（新增传输辅助工具） | `request_id,artifact_id`；artifact_id 由 BA `files.read` 上传后注入 | 校验并返回同上 artifact 元数据。一次一个文件，不发送邮件；后续发送用其标识。复用已有文件授权通道，不把文件字节放入 MCP JSON。 |
| `message_send` | `to,subject,body,request_id`；可选 `cc,bcc,attachments:[artifact_id]` | `status:"submitted"|"partially_submitted",message_id_header,accepted,rejected:[{email,code}],operation_id,note`；仅表示 SMTP 已接收，不保证最终送达或存在已发送副本。部分拒收为 partial，禁止整体重发。 |
| `message_reply` | `id,body,request_id`；可选 `attachments,reply_all=false` | 同发送；按 Reply-To/From 回复；reply_all 加原 To/Cc 并排除本人和重复地址；Re: 主题、In-Reply-To、References 保留现有语义，References 最多保留最后 20 项。 |
| `message_forward` | `id,to,body,request_id`；可选 `subject,cc,bcc,attachments` | 同发送；未给主题用 Fwd:；原邮件含原附件以 `original.eml` 附加，不仅转发可见正文。 |
| `message_mark_read` | `id,read`（布尔） | `status:"updated",read`；只修改目标邮件的 Seen。 |
| `message_move` | `id,destination_folder,request_id` | `status:"moved",note,operation_id`；只用服务器 MOVE，不降级 COPY+全局 EXPUNGE；原引用失效，重新查目标文件夹。 |
| `operations_get`（新增回执工具） | `operation_id` | 原操作的 `outcome/status/message_id_header/accepted/rejected/error`，按用户与连接隔离；查询不是重发。 |

发送附件最多 10 个，上传附件解码后合计不超过 15 MiB；to/cc/bcc 每组最多 50，去重后总收件人也不超过 50。正文上限 200000 字符，工具 schema 主题上限 998，并保留现实现的头字段校验。发件人固定为当前邮箱，Bcc 只用于信封，不写入邮件头。最终 MIME 单封以及读取原邮件均不超过 25 MiB；转发增加原 eml 后仍要检查最终大小。

### 错误与写操作

- 保留现有业务错误码：`INVALID_ACCOUNT/INVALID_INPUT/AUTH_REQUIRED/MAIL_ERROR/UNREACHABLE/STALE_REFERENCE/NOT_FOUND/TOO_LARGE/FILE_ERROR/RECIPIENTS_REFUSED/SEND_REJECTED/OUTCOME_UNKNOWN/MOVE_UNSUPPORTED`。参数、过期引用及本地文件错误不发起协议写入；网络不可达不清空授权。
- 新增托管错误：连接不存在或跨用户均不可读；来源缺失/不符为 `REFERENCE_SCOPE_REQUIRED` / `REFERENCE_SCOPE_MISMATCH`；artifact 过期、不属当前连接或被替换不可复用。沿用 artifact 的幂等冲突、配额及存储错误分类，查询其他用户资源不透露是否存在。
- send/reply/forward 的 `request_id` 在调用 SMTP 前持久化请求摘要、预生成 Message-ID 与操作回执。相同键不同内容拒绝；相同键的 success/partial/unknown 仅返回原回执。DATA 提交期间断线或最终响应无法确认返回 `OUTCOME_UNKNOWN`、Message-ID、operation_id，禁止自动重发；已明确全部拒收与 SMTP 拒绝分别返回既有错误，清理连接失败不能覆盖“已接收”。
- 超时、响应截断或 JSON 解析失败不能当作“未发送”自动重试。只有明确未执行且可重试的拒绝，才允许复用原键重试；查不到已发送副本也不能证明未发出。MOVE 断线同样不能盲目重放；已读设置是目标状态操作，必要时通过 FLAGS 复核。

### 附件传输与隔离

将[飞书 artifact 存储](../../../../super-work/internal/feishu/file_artifacts.go)抽成共享能力，不另建邮件附件服务器：仍走鉴权 `POST /v1/connections/{id}/files`（multipart `file/request_id`）与 GET 下载；provider 适配器给出真实作用域和限额。飞书继续校验应用，邮箱校验 owner/connection；不要求邮箱提供不存在的 `app_id`。

上传单文件最多 15 MiB，发送时再检查附件总量；邮件下载 artifact 可到 25 MiB，不能被现有 20 MiB 默认值截住。共享能力必须区分上传与下载限额，飞书现有配置保持原义；保留校验和、24 小时过期和默认 256 MiB/1000 文件配额，遇配额拒绝暂存，不删除源邮件或覆盖其他文件。

BA 用当前会话绑定的文件通道读取上传流，SW 只见字节和文件名。下载校验 scope、长度及 SHA256，固定访问部署 SW，不采信返回的任意 URL。与飞书现有 artifact 桥接一致，文件落到工作区，重名时自动换名保证不覆盖；不扩展沙盒任意绝对路径或原子排他写。只在按需传文件时访问沙盒，收信与推送不访问它。上传、下载失败只重试传输，不触发 SMTP 重发；邮件正文和附件属于不可信数据。

## 收信、分级与事件

### SW 持续接收

新增按用户托管的邮件服务及账号适配器，共用一套 IMAP/MIME/SMTP 领域实现；不把新托管记录写到旧“IM 配置”，也不自动接管旧 SW 邮箱。接入现有用户 core 的后台同步与 Hook 投递队列，不引入 BA/Python 热路径。可复用旧适配器经过验证的 TLS、上下文取消与 UID 增量机制，但先修正 10 MiB、附件、标准头、网易 ID 等差异。

默认轮询采用 SW 现有约 20 秒节奏；“实时”指下一轮成功同步即入队，不承诺 SMTP 到达瞬间通知。用 `(connection_id,folder,UIDVALIDITY,UID)` 记录接收位置，源邮件/分类/待摘要条目/实时事件与游标原子提交；重启与重叠读取不重复入队。网络或认证失败不推进游标，退避与诊断在 SW，不能靠 PA 定时任务补扫。

单轮限流只限制处理量，不跳过剩余 UID。超过 25 MiB、损坏 MIME 等无法完整读取的邮件，至少持久化可取得的头信息、定位和失败原因，产生可查询的异常条目，再继续后续邮件；不能沿用旧适配器在一封大邮件处无限卡住整批的行为。UIDVALIDITY 变化必须重建定位与核对去重，不能视作所有旧信都是新信。首次连接以连接时刻初始化 INBOX 游标，不推历史邮件。只持续监听 INBOX，MOVE 出去后不再通知；其他文件夹仍可按需查询。暂停或 SW 中断恢复时，积压邮件统一进入补收摘要，不逐封产生唤醒；源邮件保留可查。

### 分级与摘要

- 仅用确定性邮件头规则分批，不让 LLM 轮询分类。存在有效 `List-Unsubscribe` 或 `List-Id`，`Precedence` 为 bulk/list/junk，或 From 地址本地部分匹配明确的 noreply/no-reply/do-not-reply 类模式，进入摘要；记录命中原因。其余逐条实时入队。不根据正文猜测、不按关键字删除，不自动点击退订链接。
- 默认每 5 分钟按连接形成一批，参照[飞书 personal_digest](../../../../super-work/internal/feishu/personal_push.go)；邮箱不照搬该实现的超页跳过及长中断重置策略。原邮件正常可搜索、可读；摘要条目不各自产生 PA 投递。
- 摘要列发件人、主题、时间、截断预览及每条可直接用于 `message_get` 的 `mail_id` 与 `reference_scope`。没有条目不发送；重试复用稳定批次/分片 ID；条目、摘要事件和消费位置在同一事务提交，不因重启漏掉或重复摘要。
- 以 PA 现有上限分片：content 最多 64000 UTF-16 单位、raw 最多 16 KiB、单事件上下文最多 200000 字节；默认正文控制到 30000 Unicode 字符以内并同时校验实际编码。条目多时分多条摘要，不截掉整条邮件清单；长 Message-ID 放检索记录，推送用短稳定 ID。最终生成最少必要事件，一般一批只唤醒一次。
- 摘要保留 `category=digest`，不触发回复工作流，不伪装成可直接回复的邮件；助手读取具体条目后自行决定是否通知、回复或创建任务。暂停期间已经入库的事件与待摘要条目保留，恢复时合并为补收摘要，超限分片；真正删除连接遵循明确的删除语义。

### SW → PA 事件形状

复用[PA 平面事件](../../../apps/personal-agent/server/push.ts)及[SW PA 适配](../../../../super-work/pkg/core/pa.go)，不传附件字节。示例为实时来信：

```json
{
  "source": "superwork:<用户及账号命名空间摘要>",
  "message_id": "mail:<连接内稳定接收标识>",
  "delivery_id": "<稳定投递编号>",
  "platform": "email",
  "type": "message.received",
  "connection_id": "<SW连接编号>",
  "subscription_id": "<SW订阅编号>",
  "account_id": "<SW账号编号>",
  "chat_id": "<连接内邮件会话编号>",
  "chat_type": "p2p",
  "sender_id": "sender@example.com",
  "content": "主题、发件人及正文预览",
  "origin": "live",
  "occurred_at_ms": 1793232000000,
  "observed_at_ms": 1793232001000,
  "raw": {
    "provider": "qq-mail",
    "message_id_header": "<original@example.com>",
    "mail_id": "<供message_get使用的引用>",
    "reference_scope": {"connection_id": "<SW连接编号>"},
    "folder": "INBOX",
    "subject": "邮件主题",
    "body_truncated": true
  }
}
```

`message_id_header` 保留标准 Message-ID，用于跨收取核对、回复引用和发送结果核查；它可能缺失、重复或超长，不能直接充当 PA 唯一去重键。`message_id` 使用长度不超过 200 的稳定内部标识，结合连接/文件夹/UID 世代及必要的内容指纹关联；同一 Message-ID 但不同邮件不得被吞。PA 继续按 owner/source/message_id 去重，delivery_id 只标识投递；Message-ID 缺失时仍能接收和读取。邮件没有 `app_id`，不能虚构它。

摘要使用 `type:"message.mail_digest"`、稳定摘要 `message_id`、摘要 chat_id；raw 提供批次、分片、总条数及条目，每条含 `mail_id` 与 `reference_scope`，可直接调用 `message_get`。条目超限则拆成多条摘要事件，不丢条目、不在 raw 塞全量正文，不增加摘要查询工具。

SW 的 platform/type/connection_id/subscription_id/source 必须来自服务端账号、订阅与持久事件；原邮件头、raw 和用户 Hook payload 不能覆盖。当前 SW 的飞书 cursor 字段与 `managed_feishu_forward` 标记需要推广到托管连接概念，飞书仍输出原有 `message.personal/message.personal_digest`，不改变既有分类含义。

## PA 通用化、BA 删除与老用户

### 通用托管入口

1. PA `managed_push_tokens` 增加真实 `connector_name/platform`，绑定过程从 SDK 获得当前授权 View；路由显式接收连接器名并校验受支持的托管目录，不把“任意连接器名”当成授权。token 始终绑定 owner/connector/connection，不能串品牌；旧飞书记录可确定性补齐来源元数据，保留已有 token 和暂停意图。
2. `currentManagedAuthorization` 按 token 的 connector 查询，列表按连接器合并查询并设置有界超时，避免逐 token 串行放大。接收只查该 token 对应连接，比较 SW 权威 `push_identity`；飞书 app_id 仍必需，邮箱不凭空要求它。状态读取超时返回 503 保留数据，只有权威删除/替换才清理 token；保持现有 410/400 的生命周期及来源拒绝语义。
3. `router.ts` 的授权、诊断、绑定、暂停、删除以及客户端 schema 同步去掉飞书常量；普通推送地址保持原流程。新增邮件摘要仅作为通用事件进入现有持久队列，重复不 wake，有新事件才 wake；事件源轮询不进入 engine/proactive。
4. 共享 SDK 连接 UI 提供托管页面入口，PA/Web/嵌入式 SDK 使用同一授权类型与状态规则；邮件连接失败恢复也使用托管连接入口。当前[连接配置投影](../../../apps/personal-agent/server/connectors.ts)和飞书专用设置 UI 都需覆盖，不能只改接收路由。活动流式展示与刷新后的持久记录应一致。

### BA 瘦身与定向清理

- 两个品牌目录各只保留 `mcp.json/plugin.json`：移除个人配置 schema 声明，改为托管认证及 HTTP `/mcp/mail`，保留品牌、业务操作清单与单账号说明。服务器固定地址和身份仍由部署绑定注入。
- 删除 `builtin/connectors/{qq-mail,netease-mail}/{server.py,config.schema.json}`、`builtin/connector_runtime/mail.py`、`scripts/sync_mail_connectors.py`。原 Python 协议测试迁到 SW 后删除 BA 中相应运行时/生成一致性测试，BA 保留品牌发现、契约、文件和准入测试；扫描其他引用后同步清理。历史设计不删除，只链接本文说明取代关系。
- 包内容变化使旧连接自动失效；共享表清理走 daemon worker 的 `prepare_once()`，一次性删除 `qq-mail` / `netease-mail` 两个连接器的旧 `plugin_configuration` 与 `connector_connection` 行，已删除即 no-op，不做修订墓碑或额外快照迁移。SQLite 与生产 PostgreSQL 都验证。不解密旧密文，不动飞书、其他连接器、用户文件、全局密钥及备份。
- UI 提示“邮箱连接方式已更新，请重新连接”。不解密转存授权码，不保留旧工具路由兜底。历史邮件引用失效是本次明确接受的变化；升级不重发历史发送操作。用户重新连接成功后才开放托管操作。

## 本期不做什么与放弃的方案

本期设计不涉及上线或真实账号操作；后续实现范围不含企业/VIP 邮箱、POP3、新增自定义 SMTP/IMAP、永久删除、撤回、服务商网盘附件、自动退订、SMTP 最终送达保证、强制保存已发送副本。也不扩展 GitHub/Slack 推送、不改资源型/用户自建连接器、不建设 PA 收件轮询或 SW 多副本接收，不迁移旧 SW 工作区邮箱。新邮件分类不是过滤删除或业务处理工作流。

放弃方案 A（SW 只收信，BA 保留邮件操作）：需要在 BA/SW 各留一份授权码，维护两套 MIME/引用/附件解析；不同出口 IP 登录也增加服务商风控与排障成本，违反本次凭据单一归属。

放弃把授权码作为普通连接工具参数：会进入模型可见工具参数与执行记录，BA 的现有个人 schema 表单还会持久保存配置。专门增加一次性私有参数虽能规避部分问题，却需要新的秘密传输与清理契约，比 SW 同源表单复杂。也不复用 `browser` 启动沙盒收集表单，不扩大用户自建包的托管特权。

## 任务拆解与验收

以下是后续实现任务，不是本次已经完成的验证。依赖顺序为 T1 → T2/T3 → T4 → T5 → T6；T2 与 T3 可独立完成领域测试。每项都可在不持有真实授权码时用离线协议服务和临时数据验收，真实服务商行为由 T6 单列。

### T1 · BA/SW：托管连接契约与公共通道

- 范围：BA 契约、内置注册表、broker/准入/状态保护、SDK 授权类型；SW 按 provider 分派 `/v1/connections`、增加 `/mcp/mail`、View 身份与页面 URL；从飞书抽取 artifact 公共能力。飞书领域授权与 `/mcp` 保留。
- 依赖：无；不引入邮箱轮询。邮件服务可先使用离线适配器。
- 验收：BA 中 `cd ba && go test ./internal/host/sessionmcp ./internal/host/feishu ./internal/server`；SW 中 `go test -race ./internal/server ./internal/feishu`。增加测试证明个人包不能冒充 managed、配置中的假 URL 不改变部署路由、模型不能改 connection_id、PAT/状态不泄漏、跨用户连接与 artifact 不可读、飞书 app_id 校验不退化、邮件无 app_id 可用且 15/25 MiB 限额分别生效。真实 HTTP MCP 测试覆盖两入口同名工具 schema 隔离。SDK 执行 `cd web && pnpm --filter @blade-hq/agent-client typecheck && pnpm --filter @blade-hq/agent-client test`。

### T2 · SW：托管邮箱连接与收信推送

- 范围：新增托管邮件模块、用户加密存储、SSO 表单及品牌连接页、INBOX 接收、分类与分片摘要；通用托管 Hook/PA payload、订阅暂停/恢复/删除和诊断。领域代码共用，不接管旧工作区配置。
- 依赖：T1；遵守首次不推历史、恢复补收摘要、仅监听 INBOX、跨用户可重复连接的已定规则。
- 验收：`go test -race ./internal/mail ./internal/server ./internal/managedfeishu ./pkg/core`（`internal/mail` 为拟新增包）、`npm run build --prefix web`。离线测试涵盖双品牌单账号替换、跨用户/品牌隔离、CSRF/日志脱敏、密钥丢失、取消不覆盖、restart/cursor/digest 事务故障、UIDVALIDITY 改变、Message-ID 缺失/重复、中文头、超大/坏信后续继续、连续多页不漏、暂停与删除、不匹配 Hook 来源不可伪造。
- 可观察结果：假时钟推进一轮时普通来信立即入投递队列，群发仅进待摘要；推进 5 分钟仅形成必要摘要分片，分片包含全部条目的 mail_id/reference_scope；重复同步和重启不增加投递。不要求 BA 沙盒运行，也不调用 PA 定时任务。

### T3 · SW：全部邮件操作与安全文件传输

- 范围：实现本文 MCP 表及发送/MOVE 回执；IMAP/MIME/SMTP 共用 T2 的邮件领域，迁入 BA 协议测试用例，附件使用 T1 的共享 artifact。
- 依赖：T1；可用临时托管连接离线开发，合并时与 T2 共用实现。
- 验收：`go test -race ./internal/mail ./internal/server ./internal/feishu ./internal/connectors`、`go vet ./...`。真实序列化的内存 IMAP/SMTP 服务验证中文多条件 AND、UTF-7、只读 PEEK、UID 世代、回复全部/引用、完整 original.eml、15/25 MiB 边界、部分拒收、DATA 后断线 unknown、清理失败不改成功、相同 request_id 不再次发信、MOVE 不发 EXPUNGE；artifact 跨用户/连接、过期、校验和、配额和上传重试均有覆盖。
- 可观察结果：MCP 逐项完成原 BA 的全部邮件能力；未知发送只返回同一 Message-ID/operation_id，可查原回执，重复调用不会收到第二封。

### T4 · BA：品牌连接器瘦身、文件桥接与旧数据删除

- 范围：两个 JSON 包、托管页面共享 UI、BA 文件桥接的工作区重名换名、旧运行时/生成器删除、定向旧配置与连接行清理；保留用户其他连接与文件。
- 依赖：T1、T3；切换前 T2 接收及页面应可部署验收，不依赖新增沙盒文件服务能力。
- 验收：BA Go 三包同 T1，补 `./internal/host/pluginconfig ./internal/host/workspace`；清理集成测试分别使用 SQLite 与 PostgreSQL，验证多 worker 单次准备、幂等删除、包内容变化使旧连接失效、再次启动不清新绑定。按删除清单执行 `rg -n 'connector_runtime/mail|sync_mail_connectors|authorization_code' builtin/connectors/qq-mail builtin/connectors/netease-mail builtin/connector_runtime scripts`，不得残留邮件运行时/授权码配置入口（目录删除后调整查询范围）；历史 spec 中的记录保留。
- 可观察结果：QQ/网易各仅两个 JSON；连接不启动 stdio/沙盒，完成 SW 页面后可调用全部业务工具；文件通过工作区桥接，其他用户文件及 BA 主机路径不可读写。下载重名自动换名且原文件哈希不变，校验失败无半文件。`cd web && pnpm --filter @blade-hq/agent-client build && pnpm --filter @blade-hq/agent-react typecheck && pnpm --filter @blade-hq/agent-react build && pnpm --filter @agent/web build && pnpm --filter @agent/personal-agent build`；生产 Web 冷启动与连接面板冷缓存切换保持按需加载，嵌入式 SDK 也能完成托管连接。

### T5 · PA：按托管连接统一绑定和校验推送

- 范围：managed-push/push/router/store、SDK 消费和连接管理 UI；真实 connector/platform 元数据迁移、无邮箱分支的身份比较、摘要持久事件展示。保留已有飞书 token 与普通推送地址。
- 依赖：T1、T2、T4；可先用 SW View/事件夹具验收。
- 验收：`cd web && pnpm --filter @agent/personal-agent test && pnpm --filter @agent/personal-agent typecheck && pnpm --filter @agent/personal-agent build`。增加同一用户飞书/QQ/网易同时绑定、串连接/跨用户/伪造 app_id 拒绝、无 app_id 邮件接收、超时503不删除、暂停不误恢复、权威删除410、重复事件不 wake 的用例；核验列表读取次数按连接器合并且耗时有界。
- 可观察结果：普通来信、邮件摘要和飞书两类消息均经同一持久队列；流式看到的活动与刷新后结果一致；没有新事件时 PA 与用户沙盒没有因邮箱同步而运行。SDK/Web/PA 的连接、停用和恢复入口均验证。

### T6 · BA/SW/PA：真实授权与发布前联合验收

- 范围：选用 QQ 和网易测试账号，在明确的测试收件人间验证，不在本次调研执行。记录实际部署镜像/提交、BA→SW 内网地址、浏览器公开地址、SW→PA 地址与授权身份，不记录秘密。
- 依赖：T2–T5。
- 验收：从 BA 所在网络 `curl --fail "$BLADE_SERVICE_SUPERWORK_URL/health"`；无鉴权 `/mcp/mail` 请求应 401（健康接口 200 不代表 MCP 授权通过）。浏览器用真实 SSO 连接两品牌，分别完成查询不标读、中文搜索、发信/回复/含原附件转发、上传下载、已读和 MOVE（不支持时明确返回）。暂停/恢复及重连后验证旧引用失效。
- 可观察结果：停止用户沙盒后发送普通测试邮件和带 List-Id 的群发测试邮件，SW 分别实时入队和定期摘要，PA 仅被新事件唤醒；模拟 PA 不可达后恢复，稳定投递去重，条目总数一致。真实 SMTP 已接收、实际送达、账号风控与网络可达性分别记录，未验证项目不能用离线测试替代。SW 本地全量命令 `go test -race ./...` 的环境失败单独记录，不擅自排除用例。

## T4/T5 实现补充（2026-10-30）

本节记录本期对上文拟定方案的落实；历史 [261027 邮箱设计](../261027-mail-connectors/design.md)和协议验收记录保留，不再作为 BA 凭据收集或沙盒运行时的使用指南。

- 覆盖链路：Go `connectorHandler` 的连接状态/授权/附件 REST、`sessionmcp` 的业务工具与连接生命周期、启动准备分别检查。`agent-client` 的连接类型和 SW View 状态是公共契约；`agent-react` 的 `ConnectorConnection` 按授权方式统一分流。内置 Web 的设置页与聊天 `ConnectorPanel`、浏览器扩展和嵌入式 SDK 都消费 `AccountConnectors`；PA 设置和聊天卡片使用同一共享组件，仅由 PA 服务端提供当前用户回调。Python SDK 没有独立连接授权 View，无需添加镜像类型。
- 通用托管绑定、PAT、SW HTTP 与附件搬到 `managedconnectors`；飞书通过策略装配独有授权规划和能力检查。独立重构提交不改变请求行为。邮箱管理按最终 SW 契约转交 bind/pause/resume，finish 仍只显式提交 BA 启用。
- `plugin_configuration`、`connector_connection` 的业务读写由 Go `pluginconfig` 拥有。清理也在该拥有方实现，网关启动、加载密钥前执行。复用数据库已有的 `session_index_migrations` 持久准备记录，唯一键插入与两张表定向删除同事务提交，SQLite 写串行与 PG 唯一键冲突等待保证多个准备者只有一个删除。失败回滚标记和数据；后续启动直接 no-op，不生成连接修订墓碑，也不删除新托管绑定。
- 下载复用工作区上传已有的换名和 `CreateFileReader`，不增加文件系统原语。先在临时文件完整验证大小与哈希，再以排他创建发布，冲突自动换名，失败不发布半文件。上传仍从会话 `files.read` 读取，邮箱分别应用 15 MiB 上传、25 MiB 下载限额。
- PA 路由显式携带连接器名称，token 保存 connector_name/platform。旧飞书行只补两列，保留令牌、bound 和 enabled。状态列表按连接器合并并行读取，单次读取 1.5 秒有界；失败不删 token，只有权威不存在或替换才清理。推送身份逐项比较 SW push_identity 的受支持字段，包括不允许邮件伪造 app_id。
- 邮件与摘要沿现有持久事件队列、批次计划和活动投影；重复不唤醒。SW 的摘要正文不含每封邮件的操作引用，因此 Context 额外投影公开 `mailReferences`：从单封或摘要条目的 mail_id/reference_scope 提取，并核对事件来源。原始负载和私有字段继续不进入 Context。重启加载和即时批次使用同一个投影函数。

本期不增加邮箱轮询、SMTP/IMAP 实现、凭据迁入、离线替代、部署或真实账号测试；联合验证仍属于 T6。实际测试结果与未验证项见同目录验收记录。
