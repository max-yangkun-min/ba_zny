# 已有会话配置升级设计

## 范围与代码基线

本期完整解决 #3478。用户已确认只支持沙盒。基础是已有 `replace_session_solution_snapshot`、MCP credential/refresh、Go runner writer 与 session-maintenance 通道。创建参数中的会话身份、运行环境、父子关系、聊天分组、已退役 template/primary_skill 字段不属于可升级配置，提交这些字段返回 422。

## API 与版本

`GET /api/sessions/{id}/configuration` 查询；`PATCH` 一次提交全套或部分配置。

请求要求 `version`（调用方目标版本标识）；可带 `expected_revision` 防止覆盖另一份升级。响应包含 `session_id`、`version`、`revision` 和无凭据的 `configuration`。未经升级的会话 version=null、revision=0。revision 每次成功升级递增，同版本同请求重试不递增；同版本不同请求返回 409。version 表示通过本接口成功应用的版本，独立模型/凭据等既有接口仍保留，调用方应以查询返回的配置判断实际字段。

可更新：`solution_ref` / `solution_id` / `session_solution_asset_id` 三选一，`biz_role_id`、`model`、`enable_thinking`、`memory_enabled`、`env`、`disable_tools`、`mcp_sources`、`skip_confirmations`、`compaction_ratio`。省略保留；数组和 map 整体替换，空值集合清空；只有 enable_thinking/compaction_ratio 接受 null（恢复默认）。角色省略时保留原角色，新方案不存在该角色时明确拒绝。Solution 来源只用创建时已有的解析和所有权校验。仅切换角色时，带正式来源的方案也重新校验当前用户角色白名单；上传的用户快照沿用创建时的角色语义。

MCP 来源中凭据省略时，同 ID 保留旧凭据，新 ID 使用匿名访问；已撤销来源需要显式设置凭据。显式 bearer_token=null 表示使用匿名访问，与既有 credential API 的 null=撤销不同。来源和 include_tools 按完整列表替换，空来源列表会删除所有 session MCP 来源。工具调用继续走当前统一 dispatcher；沿用主分支最新 exposure/eager_tools 约定，eager 工具在下一轮从更新后的目录生成，lazy 工具按需 inspect。

## 所有权与提交

公开 API 校验所有者和 sandbox binding，把结构化请求送到 Go `history/configuration`。Go 用已有 history writer 锁与 StartClaim 互斥，并检查未结束 business run，防止 handoff 期间升级。持锁调用 Python session-maintenance 的 configuration 操作；不向 Python 发放锁 token，不写历史，不运行初始化。方案解析、模型校验、MCP 发现成功后才提交。

Python 在 worker thread 执行文件操作，复用跨进程技能锁和 MCP lifecycle 锁。方案/技能目录在暂存目录准备完成；只删除旧 sources manifest 记录的 Solution 管理路径，保留用户技能；新路径与用户技能或符号链接冲突时拒绝。复用快照替换的备份和回滚，新增 commit callback 将 runtime 字段和方案绑定通过一次 SQL UPDATE/commit 提交。MCP 配置、确认策略和配置版本文件失败时一并恢复。查询持 configuration 文件锁，不读取提交中间状态。Go MCP admission、来源清单与 eager 定义读取也持同一会话锁（Unix shared flock / Windows shared byte lock），把来源、凭据与目录作为一次完整读取；既有凭据轮换/目录刷新加入这把锁。锁只覆盖本地读取，网络 dispatch 在释放后进行；避免新地址配旧凭据，也不阻塞其他会话。refresh 在锁内读取来源/凭据快照，网络发现后写回时再次比较；升级或轮换后旧快照返回 409，不能覆盖新目录。正式方案的角色 SQL 校验在线程中执行。

一次升级不重新执行 init、initial_message、工作区模板生成；不修改历史、summary、当前 mode 或用户文件。升级元数据保存在现有私有 resource-meta，不新增数据库字段或环境变量。SQL 提交前的文件失败回滚；本期不新增跨存储崩溃恢复编排，进程/宿主在提交途中被强杀属于需后续审计的故障边界。

## 下一轮生效与消费链

runner prepare 在 Go 持锁下读取配置，新轮次加载最新设置。enable_thinking 覆盖历史 header 的默认值；历史不改写。Python worker 按升级 revision 失效 session-local Solution 和技能目录缓存。角色 Context 使用既有 projector 追加新快照或撤回说明，明确声明同 key 的早期规则不再是当前规则；不启用 replace_previous、不删除或改写任何已有模型消息。配置升级前的实际模型消息序列必须是升级后序列的完整前缀，包括已压缩历史与空角色撤回。摘要中历史事实保留。模型或 eager 工具 schema 变化允许缓存失效；配置升级本身保持消息前缀，服务端不承诺模型供应商缓存保留。

REST、Socket.IO、后台启动均通过同一 Go writer admission；child/workflow 读取相同 session 配置。session MCP list/inspect/run 授权从当前来源和 include_tools 读取；连接缓存的 revision 包含 URL 摘要，修改同 ID 来源地址也会重新连接。内置 Web、扩展和嵌入式宿主消费 agent-client，无新增 UI；同时提供 Python SDK 请求类型与调用方法。

## 验证

验证真实旧 session 的快照、历史/压缩摘要、用户文件和用户技能保留，升级字段与新建目标配置一致；非法来源、角色、技能冲突、SQL 提交失败回滚；重复版本/CAS；所有权和 daemon 拒绝。Go 验证 callback 持锁、busy 与 handoff 拒绝，错误状态透传且不改历史；模型 Context 投影与 MCP 增删白名单在实际运行链路验证。Python 同步 IO 全部位于线程，针对新增读取和异步验证提供 event-loop 证据。SDK 做类型和请求链路验证。

Solution 的 `skill_tools_enabled`、是否为 `solution-app`、是否采用 `night_build` 安全策略会影响 system 前缀，属于创建时策略；升级时跨值修改返回 422，其他字段也不会部分提交。角色规则和方案技能可正常升级。

作战模板已在 #3489 退役；本接口不恢复模板创建或升级能力。

已应用的版本 ID 持久保留：当前版本相同请求幂等返回；被后续升级覆盖的版本返回 409，禁止延迟重试回滚配置。主动回退配置应提交新的版本 ID。

运行准入复查：Go 在 PrepareRun 前持共享 configuration 锁读取配置标记（revision 与 publication_generation），进入 StartClaim writer 的 callback 后再比较。升级若在准备窗口提交，则返回既有 PreclaimError，保留投递且不写 run_start、不打开工具；下一次尝试重新准备全部配置。共享锁防止读取提交中间的标记；短提交区在发布 MCP/运行配置前增加内部 publication_generation，失败回滚再次增加代次并恢复公开 version/revision，使跨 worker Solution/技能缓存一起失效，保证读过中间资源的准备结果同样失效；核对全部在 Go 本地完成，不新增 Python 请求或 event-loop IO。

Python Solution 查询复用提交已经持有的会话 Skill 锁，统一覆盖 metadata、SQL 绑定及快照/缓存读取；配置 GET 按 Skill → configuration 顺序持锁，避免锁顺序反转。另一 worker 在 SQL 阻塞期间等待，回滚后只读到旧配置。缓存读路径本地 5×200 次测量：无锁 0.0187 ms/次，持锁 0.2103 ms/次，增加约 0.192 ms；运行读取已在线程中，阻塞并发测试证明 event loop 仍可调度。

共享 Solution 快照替换方法自行持有会话 Skill 锁，覆盖测试会话 init/reset 等所有写入口。独立替换也持 configuration 锁并增加发布代次，保持原公开配置 version/revision，避免跨 worker 缓存与 Go 预准备遗漏失效；配置 API callback 继续复用其全套提交边界。

分组会话复用现有 validate_group_session 约束并传入来源身份：允许通用助手和自定义方案，拒绝内置专用方案；升级保留分组绑定。内置方案升级只替换技能和 setup，不持久化方案目录，继续跟随镜像中的内置包。

慢准备只持会话 Skill 锁：Solution/技能复制和 Hub 技能下载不持全局 MCP lifecycle 锁或 configuration 锁。准备只持 Skill 锁，之后通过共享替换方法的 publication context 取得 MCP/configuration 锁；目录替换、setup、SQL、版本与回滚都在这段短边界内。Go 会话详情在 SQL 和方案文件读取期间持 `.blade/configuration.lock` 共享锁，publication context 同时持其独占锁；该目录在无 MCP 的会话中也存在。独立方案替换同样在短替换区取得这把锁，Python 读者仍由 Skill 锁隔离。Go 预准备的旧标记仍由持 writer 的准入复查失效。仅本地运行字段升级不查询 OAuth；仅 Hub 方案可见性或所选角色的 imported Skills 需要凭据时解析当前用户 PAT。

发布等待回归：持全局 MCP 锁阻塞提交时，旧方案文件/setup 保持原样；Go 详情在文件已替换、SQL 未提交时等待，提交后读取匹配的 setup/model。准备时全局锁仍可被其他会话取得。

提交后的响应读取位于快照替换回调之外；读取失败只影响响应，不回滚已提交的方案/技能/setup/SQL。相同版本重试返回已应用配置。运行绑定处于 closing 时，公开 GET/PATCH 与既有生命周期语义一致返回 503。

Go 详情、列表、搜索共享 sessions.ReadEnableThinking：配置元数据的 bool/null 覆盖历史 header，字段缺省使用 header；不改写历史。三种消费投影覆盖 header 默认、false、null 的回归并核对历史字节不变。

同步 #3491 退役模板字段：配置 SQL 不再写 template_id，分组校验采用新的身份参数签名；不恢复已删除入口。

## 配置来源与提交边界审计

累计 Codex 意见达到 21 条后重新审视完整实现。共同根因是既有会话的多种资源来源和读写入口，并非需要新增生命周期状态：公开查询应投影**当前绑定的有效配置**，升级只在既有 Go writer 内完整发布。边界如下。

| 配置来源 | 权威来源 | 查询语义 |
| --- | --- | --- |
| 上传/Hub 会话快照 | SQL 身份 + 已发布的 setup/方案快照 | 使用会话固定版本，不跟踪远端包变化 |
| 内置方案 | SQL builtin 身份 + 当前镜像 registry | 方案/角色版本从 registry 投影；setup 是运行技能刷新时的记录 |
| 运行设置 | SQL 与私有配置/MCP 文件 | thinking 元数据覆盖历史 header；省略字段保留，集合整体替换 |
| 升级版本 | 私有 version/revision/请求摘要 | 表示 API 已提交升级；不等同于内置包版本 |

| 阶段 | 文件/SQL | 失败结果 |
| --- | --- | --- |
| 准备与下载 | 私有暂存树，旧发布资源保持不变 | 丢弃暂存，版本不递增 |
| publication context | 短锁覆盖目录/setup/MCP/版本/SQL | SQL 提交失败时恢复旧文件；发布代次失效缓存/预准备 |
| SQL 已提交与响应读取 | 已发布资源不可因读取错误回滚 | 查询/同版本重试得到已提交配置 |

审计核对公开 API/SDK、runner 准入、Go 详情/列表/搜索、MCP 来源/凭据/目录及独立方案替换：写者收敛到共享替换/publication 边界，读者使用对应锁和同一 thinking 投影。Go writer 拥有运行互斥，Skill 锁隔离同会话方案准备与 Python 读者，MCP/configuration 锁只保护短发布，详情锁覆盖无 MCP 会话；不存在新的运行状态机。历史投影保留原机制，升级只追加 Context。

因此保留该设计，修正有效配置的来源投影：内置版本读取当前 registry，不在配置 GET 中触发运行技能的惰性刷新，以避免查询引入下载/写副作用。原有运行入口继续负责内置技能刷新。验证扩展已有内置镜像绑定回归，在惰性刷新前检查 GET 和 runtime-only PATCH 的方案/角色版本；冻结快照、消息前缀、失败阶段和并发读写沿用已有矩阵。

审计补齐两类已有会话边界：旧 Hub/上传快照的基本 `.sources.json` 缺少管理路径字段时，从当前绑定快照和角色推导旧管理路径，只在暂存树写新清单；复用路径不误判用户冲突，更换路径会删除旧管理技能，用户技能保留。已有明确管理字段（含空列表）仍为权威来源，不新增启动期迁移。

Go 详情、列表与搜索通过同一 `GetConfigurationSnapshot` 取得 `.blade` 读锁并重新读取 SQL 行，再构造文件字段投影。列表/搜索候选集保持原分页/索引查询，返回的每个会话配置来自同一发布边界；删除的候选行忽略。代价是每个返回投影多一次 Go SQL 查询，不调用 Python，不持全页锁。SQLite 本地 200 次投影测量：原投影 0.0640 ms/行，持锁新 SQL 行 0.1079 ms/行，增加 0.0439 ms/行；PG 的网络往返不由此基准推断。三种投影 × 提交/回滚的阻塞矩阵验证不会暴露未提交 thinking 或混合 SQL 字段。

沙盒边界读取包含 closed 的持久 runtime 身份；closed daemon/native 仍拒绝（422），不将其误判为未绑定沙盒。closing 单独返回 503。
