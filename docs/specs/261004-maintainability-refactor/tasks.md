# 实施计划

本地实现与验证见 [集中记录](integration-validation.md)。复选框代表整体交付状态，待当前 head CI 和 review 完成后更新，不能把尚未合并写成已交付。

默认每个子项独立实现 commit；发生共享文件交叉修改时，以集中验证后的集成 commit 收拢并保留逐项证据。独立 worktree 开发，整体非 draft PR；涉及配套仓库时用明确关联 PR。实现提交以本期真实 main 基线为起点，保留逐项交付证据。

- [ ] R01 #3241 退役 Python 循环残留，让测试覆盖真实 Go 执行路径
  - 工作线：A 后端退役；前置：无
  - 实现：先列出旧入口、动态注册及测试消费者。把 Context 去重、Unavailable 保留、压缩后补全、MCP secret 不进入 prompt 的有效断言接到现有 Python query + Go writer 夹具；已有等价断言直接复用。删除 chat_hooks/chat_retry、测试退出后的 open_step，以及无读者的 projection factory/drainer。只删除专属流式状态，不删除仍为 REST 历史服务的 ProjectionBuilder 或共享 helper。
  - 验证：旧符号生产引用清零；默认 pytest collection 不再加载失效导入；Context 相关 Go/Python 回归通过，包含压缩后重建和加载失败；PR 列出每项旧断言的新归属。

- [ ] R02 #3242 输入历史保存 EditorJSON，完整保留引用身份
  - 工作线：B 输入与扩展；前置：无
  - 实现：InputHistoryEntry 保存版本化 editor document JSON 和原有必要附件元数据；写入与读取时限制在支持的节点/属性、复制内容，避免共享可变对象。HomeInput 和 ChatInput 从 editor.getJSON() 写入，召回直接 setContent；发送时才派生 text/kbIds/topicAssetRefs。移除历史路径的 indexOf 名称匹配与 topic 文本替换。旧的短命 sessionStorage 格式按版本失效，保留普通 initialDraft/externalDraft 的纯文本入口。
  - 验证：两种输入框共用 round-trip 场景：同名不同 ID、前缀重叠、重复提及、多行、KB+topic 混合、纯文本 @、旧格式、非法 JSON、切 topic；发送前后 ID 完全一致。

- [ ] R03 #3243 扩展首条和后续消息共用完整发送契约
  - 工作线：B 输入与扩展；前置：无
  - 实现：将首次发送拆成 ensure session + bind tab 的宿主准备阶段，随后调用已有 SDK commandTransport 的标准发送映射。将完整选项传到现有后台 sidepanel:command 边界；后台继续 runWithControl、窗口/标签检查及浏览器 Context。会话准备成功后才发送，失败不发送、不重复创建；现有会话复用相同函数。仅在调用清零后删除普通消息的 model-only REST 分支，保留 resume/AskUserAnswer REST 功能。
  - 验证：同一输入首次/第二次 payload 的 model、thinking_override、reasoning_level、kb_ids、topic_asset_refs 一致；创建一次、失败可重试；控制暂停/标签移出/侧栏关闭与 resume/AskUserAnswer 回归。

- [ ] R04 #3244 修正活跃架构知识并缩短 user-browser Skill 入口
  - 工作线：C 文档与构建；前置：无
  - 实现：保留 Skill 的路由、粗流程、权限边界和真实踩坑，把详细表单技巧移入同包 references 并明确按需入口。用真实 Read 的行号格式计算预算并给入口留余量。更新活跃架构入口的 owner、端口、Go/Python/SDK 边界和已经完成的迁移链接；修正 coverage-scan 中失效的消费者说明。只对当前被引用的历史 spec 标明 superseded 链接，不批量归档。
  - 验证：入口格式化长度小于 20,000 且 references 链接存在；关键授权内容迁移前后逐项核对；真实源码路径/模块归属核对。文案不机械堆单测。

- [ ] R05 #3245 协议类型生成改成单向输入，支持冷启动重建
  - 工作线：C 文档与构建；前置：无
  - 实现：把二进制 ASR override 放入明确的手写输入模块，由 gen-types.mjs 导入；生成器只读取 schema 和该输入，完全不读 socket-events.ts。删除 readManualOverrides 的 regex/fallback 双定义。将输出目标参数化为测试可用的临时目录或注入输出路径，默认命令行为保持不变。修正受影响的说明与生成产物。
  - 验证：无旧输出、有旧输出、连续两次生成字节一致；现有 gen:types:check 和 api:check；三种 ASR 形态类型检查。

- [ ] R06 #3246 删除 Web 与 SDK 已确认相同的纯聊天工具函数
  - 工作线：D SDK 纯逻辑；前置：无
  - 实现：保留 Web import façade，将 normalizeMessageContent/getTextContent/buildMessageContent/contentPreview/extractTextAttachments/getImageParts/getFileParts/groupMessagesByLoop 从现有 SDK 出口转出；computer helper 复用 agent-react 已有适当内部出口，避免重型 barrel 依赖。删除对应重复函数体和过时同步注释。类型差异逐消费者核对，不直接合并所有 Solution/ConnectionStatus。
  - 验证：共享样本覆盖文本、附件、图像、子循环分组和 computer launch 判定；Web/SDK typecheck、相关 unit 与生产 bundle 检查。

- [ ] R07 #3247 完整退出自定义 QuickScenario 链路
  - 工作线：E 功能退役；前置：无
  - 实现：以 #2670 当前消费者清单核对真实路径，沿 UI 自定义配置入口→REST→store/文件加载→执行与 init_script 逐层去除。先区分通用快捷发送/内置建议与自定义 QuickScenario，仅退出后者。公开 ImportPreview 若包含旧字段，保留解码兼容并明确忽略/提示，不把旧字段当执行入口；不迁移 init_script 到新宿主。
  - 验证：Web/SDK 首页与会话无残留自定义入口；旧导入包可读且不执行旧脚本；启动不再依赖场景文件；相关 REST/SDK 契约明确兼容结果。

- [ ] R08 #3248 退出 BLADE_SKILL_PATHS 与旧技能源同步机制
  - 工作线：E 功能退役；前置：无
  - 实现：核查变量读取、挂载准备、快照来源、resync 路由和 CLI 消费。退出本地源读取与多源挂载；内置 Skill、Hub 下载和会话快照各保留现有单一来源。非空 BLADE_SKILL_PATHS 提供明确配置错误与迁移说明，空或未设置不阻断启动。仅移除该机制的 resync 操作，不能删除正常 Skill 更新。
  - 验证：未设置/空/非空环境变量；新旧会话 Skill 快照、Hub 下载、内置 Skill 可用；多 worker 不再准备旧共享目录；消费者检索清零。

- [ ] R09 #3249 root 与 child 共用 Go Context 投影决策
  - 工作线：F Runtime Context；前置：1, 18
  - 实现：Python contributor 继续交付完整 atoms 及 Present/Absent/Unavailable，不拥有是否写 Context 的决策。child-spec 返回冻结来源与 atoms，由 Go 在 child 生命周期内调用 root 所用 projector，生成模型 Context 和持久事件。保留 child 作用域、父快照选择、完整值→diff 与压缩重建语义。对内部 payload 的兼容明确以同版本 BA/runner 配套交付，不偷偷永久并存两个 projector。
  - 验证：用 R18 样本覆盖 root/child 的一次注入、更新/删除、Unavailable、压缩后完整重建、重启续跑与父子隔离；已有 runner Context suite。

- [ ] R10 #3250 收敛 @ 候选控制器并保留结构化引用链
  - 工作线：B 输入与扩展；前置：2, 3
  - 实现：把候选查询/取消/序号判定抽到 agent-react 的小型 controller 或 hook，输入 query、当前身份/topic、现有固定来源适配器，输出分组候选与 loading/error；HomeInput/ChatInput 共用。保留当前 hardcode 来源注册，结构化节点由 R02 持有，发送使用现有 kb_ids/topic_asset_refs，经现有 contributor 注入。只有完整采用 #3196 才改 wire 为 context_refs，本项不隐式开启其全部迁移。
  - 验证：两输入框同组输入、快速查询变化、来源失败、切身份/topic、取消及混合引用；不按 label 猜 ID，Context 正文边界不变。

- [ ] R11 #3251 MCP 工具展示使用显式身份，退出 shell 词法反推
  - 工作线：F Runtime Context；前置：18
  - 实现：原生 MCP 使用冻结目录给出 server_id/tool_name/display_name，root/child、正常结果与 partial-provider-error 配对结果共用显式身份；未知目标与普通 Bash 不伪造归因。源码审计发现 CLI-only MCP Apps receipt 仍依赖命令入口验证，因此保留并隔离命名为 legacy_cli_source_for_command，既有 CLI UI/callback 行为不变；不为消灭 parser 强行新增 transport。详见 r11.md。
  - 验证：同名工具来自不同 server、参数管道/引号、普通 Bash 文本、root/child、历史回放与未知 metadata 兼容；secret 不进展示和日志。

- [ ] R12 #3252 按资源语义收敛会话访问规则与对拍样本
  - 工作线：G 权限与并发；前置：18
  - 实现：先冻结当前资源×owner/member/shared/outsider 的访问矩阵与错误隐藏策略，再在 host/Go 对应领域内共享同语义纯 predicate。REST/Socket 只负责身份解析与错误映射。legacy extra_info 的 project member 差异先保留并显式记为兼容差异，不能擅自扩权；只对语义确定相同的分支消重复。
  - 验证：同一安全样本覆盖 Python/Go、REST/Socket 与公开/内部资源；未知用户/删除会话/项目成员撤销；验证失败保持 fail closed。

- [ ] R13 #3253 收窄 scheduler 恢复范围并修复可复现的 SQLite 竞争
  - 工作线：G 权限与并发；前置：无
  - 实现：先用两个真实进程/独立连接构造最小复现。恢复只操作已确认失去 owner 的任务，复用现有 worker/run owner 与持久状态；优先单点恢复 owner/条件更新，不另造 lease 系统。端口分配使用一个数据库事务、条件 UPDATE 并检查 rowcount，失败重试重新选择；admin bootstrap 仅在可复现竞争时收进现有事务边界。PG advisory/row lock 保留。
  - 验证：两个 worker 一运行一启动、旧 owner 退出、重复恢复、两个进程同时分配端口/初始化；SQLite 必跑，PG 受影响路径用现有测试或真实实例；不靠长 sleep。

- [ ] R14 #3254 移出真实同步 IO 热点，保持事件循环所有权
  - 工作线：A 后端退役；前置：12
  - 实现：对选中资源路由用可控慢存储证明 loop 被阻塞，提取最小同步读取闭包交给 asyncio.to_thread，并在闭包内建立/结束 DB session；把 create_task/asyncio 对象操作留在原 loop。复用现有 owner 校验结果，避免重复读取。仅纯同步且不调 loop 的端点可改 def。
  - 验证：慢 fake storage 与旁路 heartbeat 并发证明 loop 能前进；请求结果/权限失败与取消不变；resources.sync.ensure 仍在 running loop 创建任务。

- [ ] R15 #3255 Engine 查询服务显式窄依赖并退出 host 反向导入
  - 工作线：A 后端退役；前置：1, 9
  - 实现：以真实消费者为准定义小的依赖集合/Protocol，RuntimeQueryServices 显式接收 context loader、session lookup、配置快照等所需服务而非 Engine。server composition root 注入项目标题回调，host 不获取 server 全局 store；回调保留现有条件更新 CAS。绑定执行消费者继续用 runtime_for_session(session_id)，只迁本项触及入口，路径不承担身份。
  - 验证：无需构造几十私有属性即可独立测查询服务；host 无 server.deps 导入；标题空值/已命名/并发 CAS；bound runtime 的错误身份拒绝。

- [ ] R16 #3256 入口路由所有权显式化，补生产与开发契约对照
  - 工作线：H 入口与发布；前置：无
  - 实现：以当前 Go 路由表及生成器为权威，把 method/path/query 特例与 owner 明确在已有结构中；测试解析真实 nginx include，与 dev fallback 对拍。明确 q 搜索、turn-index 仍由 Python 服务，先消重复路由声明/失效说明，不假称已迁 Go。cluster/mess 保留兼容并补显式拓扑说明/检测；是否下线需实际使用证据，不默认删除。
  - 验证：表驱动覆盖公开 version、普通 session、q 搜索、turn-index、WebSocket、internal 禁止访问、未匹配 fallback；使用实际生成配置而非手写测试副本。

- [ ] R17 #3257 对齐 BA/runner 发布配置并提取重复构建步骤
  - 工作线：H 入口与发布；前置：16
  - 实现：在配套部署定义中给 runner 配置可达的 BA 内部地址，公开入口继续拒绝 /internal；版本 manifest 明确 BA/runner revision、架构、内部端口与 workspace 挂载的一致组合。沿既有构建脚本抽一段重复 native 预编译步骤，正式/dev 仅调用同一实现，tag/registry/权限仍各归原 workflow。旧分支缺脚本时保留已有 Docker 编译回退。
  - 验证：静态配置+容器 smoke 验证 runner 内部请求成功、公开 internal 404、同一 workspace；构建脚本分支测试包含旧线回退与 cache miss；不把打包通过当升级/回退通过。

- [ ] R18 #3258 跨语言共享少量行为 fixture，保护 Context 与事件语义
  - 工作线：F Runtime Context；前置：无
  - 实现：复用现有 fixture owner/格式，加入小型完整输入与预期的 Context 三态/压缩恢复、事件终态/子回路和首发选项样本。每种语言通过真实公开处理入口读取相同样本，比较规范化后的产品语义；只允许 token 增量合并等已明确差异，不抹掉顺序/身份。测试 helper 按实际共享提取，不搬整个 tests 目录。
  - 验证：至少一个字段删除、事件乱序/重复终态和 Context Unavailable mutation 能使相应测试失败；既有 parity CI 继续运行；离线可重复。

- [ ] R19 #3259 扩展行为测试进入 CI，减少源码形状断言
  - 工作线：C 文档与构建；前置：3
  - 实现：为现有快 unit 集合定义明确 script，接入现有 extension job；真实 browser tests 分组，不混进无浏览器单元阶段。复用 R03 的首发/后续 payload 与窗口控制行为测试，删除被它们替代的对应 regex。local_check 与 CI 对该检查调用同一脚本，保留当前分片/collection 与 native 验证。
  - 验证：故意遗漏 kbIds 或破坏窗口归属必红；仅函数搬动不红；列明实际执行的测试数量和 browser 未覆盖项；相关 build/typecheck。

- [ ] R20 #3260 明确配置与依赖所有权，保护可打包消费者
  - 工作线：D SDK 纯逻辑；前置：5, 6
  - 实现：把已确认直接消费的依赖声明放回 Web 包，版本不升级；核对根真实消费者后再移除对应运行依赖。保留 TS5 compiler API 与 native7 类型检查分工并写清理由。对 BA/runner 共同使用的本期配置（内部地址、workspace、runner 开关）建立小型来源/default 清单，复用 config.Load 和现有 Python settings，删同项重复解析，不重构177个变量。用实际 tarball 的离线消费者检查公开及第一方必需出口、CSS、strict/skipLibCheck=false 完整声明图；保留声明真正依赖的锁定版本闭包，明确消费者 Node ambient types，避免 workspace 兜底。详见 r20-package-ownership.md。
  - 验证：frozen-lockfile 安装、受影响 app build/typecheck；pack 后消费者不依赖 workspace源码/根幽灵依赖；配置 unset/empty/explicit 语义一致，API报告和轻量包体门禁。

