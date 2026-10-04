## 本期目标与设计基线
从外部 28 条建议及源码复核结论中，选择 **20 个可执行、收益明确的重构切片**。原建议有重叠和过宽内容，按实际结果合并/拆分，下面保留 D 编号映射；不是照单实施 20 个大框架。
基线：`5b68dc4a90c374af28b086e1271f3b572b9dfa92`（2026-10-04 再核 main 未变化）。
详细方案由 Picker 亲自制定；实现者可调整局部命名，不能改变语义、扩展范围或自行另造框架。

## 硬性约定
- I1：保留 Context contributor；领域来源给事实，投影拥有者作决策。正文、引用身份与系统 Context 分开
- I2：不改变权限边界、凭据生命周期、会话身份/generation fence、文件锁、终态/取消所有权
- I3：实时与历史语义一致；SDK、内置 Web、extension 都按实际消费者接线
- I4：每项删除一个明确重复来源或错误路径，必须包含消费者改线和相关测试，不能只放新抽象
- I5：验证与风险成比例。明确 passed/failed/not-run；不以全量故障穷举、容量指标、Windows 或新 VM 作为本 BIG 验收条件
- I6：#3143 已完成，不重新打开。正式发版、生产部署、完整升级/回退仍由 #3147 等跟踪
- I7：开发与评审在云端电脑；MBP 仅已有授权的 GitHub 机械操作、构建和真机测试。可选择的执行任务用 GPT-6.1 medium，支持时 fast；不能选择的通道不宣称已启用 fast

## 选择结果、具体方案与并行关系
### R01 退役 Python 循环残留，让测试覆盖真实 Go 执行路径
- 来源 D01、D23；成本 S–M，风险 中；工作线 A 后端退役
- 必要性：当前已切到 Go runner，旧 hooks/retry 仍导入不存在的符号，open_step 只被旧测试使用，继续维护会给出错误的验收信号。
- 具体方案：先列出旧入口、动态注册及测试消费者。把 Context 去重、Unavailable 保留、压缩后补全、MCP secret 不进入 prompt 的有效断言接到现有 Python query + Go writer 夹具；已有等价断言直接复用。删除 chat_hooks/chat_retry、测试退出后的 open_step，以及无读者的 projection factory/drainer。只删除专属流式状态，不删除仍为 REST 历史服务的 ProjectionBuilder 或共享 helper。
- 不变量：保留 ManualCompactionConflictError、contributor 单测、历史读取与脱敏、Go 写入锁和终态语义；不复活旧 Python 循环满足测试。
- 验收：旧符号生产引用清零；默认 pytest collection 不再加载失效导入；Context 相关 Go/Python 回归通过，包含压缩后重建和加载失败；PR 列出每项旧断言的新归属。
- 退出/非目标：删除的代码必须有消费者核查；没有迁移价值的纯旧实现测试可以删除并说明。非目标：删除所有 Python 投影、全仓 deadcode 自动清理。
- 前置：无，可并行

### R02 输入历史保存 EditorJSON，完整保留引用身份
- 来源 D09、D17；成本 S，风险 低；工作线 B 输入与扩展
- 必要性：已复现同名与名称前缀重叠的知识库在历史召回时丢失 ID，根因是从显示文字反推引用。
- 具体方案：InputHistoryEntry 保存版本化 editor document JSON 和原有必要附件元数据；写入与读取时限制在支持的节点/属性、复制内容，避免共享可变对象。HomeInput 和 ChatInput 从 editor.getJSON() 写入，召回直接 setContent；发送时才派生 text/kbIds/topicAssetRefs。移除历史路径的 indexOf 名称匹配与 topic 文本替换。旧的短命 sessionStorage 格式按版本失效，保留普通 initialDraft/externalDraft 的纯文本入口。
- 不变量：保持 50 条上限、身份/会话隔离与现有草稿语义；用户手打 @文本不能自动获得引用身份；切换 topic 时不复用旧 topic asset。
- 验收：两种输入框共用 round-trip 场景：同名不同 ID、前缀重叠、重复提及、多行、KB+topic 混合、纯文本 @、旧格式、非法 JSON、切 topic；发送前后 ID 完全一致。
- 退出/非目标：历史恢复不再根据名称重建身份；不改服务器历史，不造 mention registry，不破坏既有公共导出。
- 前置：无，可并行

### R03 扩展首条和后续消息共用完整发送契约
- 来源 D08、D09；成本 M，风险 中；工作线 B 输入与扩展
- 必要性：首发路径目前只传 model，丢失 kbIds/topicAssetRefs/thinkingOverride/reasoningLevel；后续走完整 SDK 契约。
- 具体方案：将首次发送拆成 ensure session + bind tab 的宿主准备阶段，随后调用已有 SDK commandTransport 的标准发送映射。将完整选项传到现有后台 sidepanel:command 边界；后台继续 runWithControl、窗口/标签检查及浏览器 Context。会话准备成功后才发送，失败不发送、不重复创建；现有会话复用相同函数。仅在调用清零后删除普通消息的 model-only REST 分支，保留 resume/AskUserAnswer REST 功能。
- 不变量：不绕过后台控制权、暂停和归属检查；正文与 Context 分开；取消侧栏观察不随意停止已接受的 run；不扩大 REST 权限。
- 验收：同一输入首次/第二次 payload 的 model、thinking_override、reasoning_level、kb_ids、topic_asset_refs 一致；创建一次、失败可重试；控制暂停/标签移出/侧栏关闭与 resume/AskUserAnswer 回归。
- 退出/非目标：普通首发退出窄化分支；保留浏览器特有生命周期。与 R19 的测试接线分工：本项写行为测试，R19 接 CI。
- 前置：无，可并行

### R04 修正活跃架构知识并缩短 user-browser Skill 入口
- 来源 D28；成本 S，风险 低；工作线 C 文档与构建
- 必要性：user-browser 加行号后 23,235 字符超过 Read 20,000 阈值；部分当前入口文档仍描述旧运行时和两套完整聊天 UI。
- 具体方案：保留 Skill 的路由、粗流程、权限边界和真实踩坑，把详细表单技巧移入同包 references 并明确按需入口。用真实 Read 的行号格式计算预算并给入口留余量。更新活跃架构入口的 owner、端口、Go/Python/SDK 边界和已经完成的迁移链接；修正 coverage-scan 中失效的消费者说明。只对当前被引用的历史 spec 标明 superseded 链接，不批量归档。
- 不变量：不弱化安全与授权规则；不改业务提示目标；sandbox-browser 当前未超标，不能凭旧数字一起大改。
- 验收：入口格式化长度小于 20,000 且 references 链接存在；关键授权内容迁移前后逐项核对；真实源码路径/模块归属核对。文案不机械堆单测。
- 退出/非目标：一次 Read 能完整读入口；保留历史背景。非目标：批量关闭旧 issue、重写所有 Skill、按年龄删除 spec。
- 前置：无，可并行

### R05 协议类型生成改成单向输入，支持冷启动重建
- 来源 D10；成本 S–M，风险 低；工作线 C 文档与构建
- 必要性：生成器读取上次输出里的 manual overrides，冷生成会丢失 ASR 的对象输入形式，现有热生成 drift check 可能检测不到。
- 具体方案：把二进制 ASR override 放入明确的手写输入模块，由 gen-types.mjs 导入；生成器只读取 schema 和该输入，完全不读 socket-events.ts。删除 readManualOverrides 的 regex/fallback 双定义。将输出目标参数化为测试可用的临时目录或注入输出路径，默认命令行为保持不变。修正受影响的说明与生成产物。
- 不变量：保留 ArrayBuffer、Uint8Array、{pcm, request_id} 三种输入；不新建全仓 schema 平台或更换生成器，不夹带公共 API 破坏。
- 验收：无旧输出、有旧输出、连续两次生成字节一致；现有 gen:types:check 和 api:check；三种 ASR 形态类型检查。
- 退出/非目标：删去读旧产物路径，冷构建可重现；无真实发布步骤。
- 前置：无，可并行

### R06 删除 Web 与 SDK 已确认相同的纯聊天工具函数
- 来源 D18；成本 S，风险 低；工作线 D SDK 纯逻辑
- 必要性：8 个 message helper 函数体相同，computer-command 去注释后相同；维护副本没有独立产品价值。
- 具体方案：保留 Web import façade，将 normalizeMessageContent/getTextContent/buildMessageContent/contentPreview/extractTextAttachments/getImageParts/getFileParts/groupMessagesByLoop 从现有 SDK 出口转出；computer helper 复用 agent-react 已有适当内部出口，避免重型 barrel 依赖。删除对应重复函数体和过时同步注释。类型差异逐消费者核对，不直接合并所有 Solution/ConnectionStatus。
- 不变量：函数行为、异常、数组顺序和附件形态不变；内部调试日志 API 不进入公开 SDK；不因去重引入首屏重包。
- 验收：共享样本覆盖文本、附件、图像、子循环分组和 computer launch 判定；Web/SDK typecheck、相关 unit 与生产 bundle 检查。
- 退出/非目标：已证明相同的逻辑只有一个实现；未证明无用的 file-tree 等不顺手删。
- 前置：无，可并行

### R07 完整退出自定义 QuickScenario 链路
- 来源 D22；成本 M，风险 中；工作线 E 功能退役
- 必要性：承接 #2670 已有退役方向，避免继续修理不生效的自定义常用语功能。
- 具体方案：以 #2670 当前消费者清单核对真实路径，沿 UI 自定义配置入口→REST→store/文件加载→执行与 init_script 逐层去除。先区分通用快捷发送/内置建议与自定义 QuickScenario，仅退出后者。公开 ImportPreview 若包含旧字段，保留解码兼容并明确忽略/提示，不把旧字段当执行入口；不迁移 init_script 到新宿主。
- 不变量：不删除用户磁盘/数据库旧数据，数据可留存但不再执行；保留普通输入与合理的内置建议；不处理 ship_attack/旧会话目录。
- 验收：Web/SDK 首页与会话无残留自定义入口；旧导入包可读且不执行旧脚本；启动不再依赖场景文件；相关 REST/SDK 契约明确兼容结果。
- 退出/非目标：产品与执行链都退出，无隐形后台执行；现存 #2670 以 Related to 关联，完全覆盖后再使用关闭关键字。
- 前置：无，可并行

### R08 退出 BLADE_SKILL_PATHS 与旧技能源同步机制
- 来源 D22；成本 M，风险 中；工作线 E 功能退役
- 必要性：承接 #2788，去除本地多源注入/resync/.sandbox-skill-sources 准备的额外生命周期。
- 具体方案：核查变量读取、挂载准备、快照来源、resync 路由和 CLI 消费。退出本地源读取与多源挂载；内置 Skill、Hub 下载和会话快照各保留现有单一来源。非空 BLADE_SKILL_PATHS 提供明确配置错误与迁移说明，空或未设置不阻断启动。仅移除该机制的 resync 操作，不能删除正常 Skill 更新。
- 不变量：不自动删用户技能源目录、不把配置错误静默吞掉；现有会话快照继续可读；沙盒/daemon 来源一致。
- 验收：未设置/空/非空环境变量；新旧会话 Skill 快照、Hub 下载、内置 Skill 可用；多 worker 不再准备旧共享目录；消费者检索清零。
- 退出/非目标：旧变量仅保留显式拒绝/迁移提示，非空错误可行动；文档与部署示例同步，不牵连其它 Skill 系统。
- 前置：无，可并行

### R09 root 与 child 共用 Go Context 投影决策
- 来源 D03、D04；成本 M，风险 中；工作线 F Runtime Context
- 必要性：root 已由 Go 决定 Context 记录，child-spec 仍在 Python 投影并交付 messages+records，产生两个决策拥有者。
- 具体方案：Python contributor 继续交付完整 atoms 及 Present/Absent/Unavailable，不拥有是否写 Context 的决策。child-spec 返回冻结来源与 atoms，由 Go 在 child 生命周期内调用 root 所用 projector，生成模型 Context 和持久事件。保留 child 作用域、父快照选择、完整值→diff 与压缩重建语义。对内部 payload 的兼容明确以同版本 BA/runner 配套交付，不偷偷永久并存两个 projector。
- 不变量：Unavailable 保留上次有效值，Absent 才清除；冻结为空仍是合法快照，不因续跑重载来源；凭据不落盘；用户正文不混入系统 Context。
- 验收：用 R18 样本覆盖 root/child 的一次注入、更新/删除、Unavailable、压缩后完整重建、重启续跑与父子隔离；已有 runner Context suite。
- 退出/非目标：child 执行不再调用 Python ContextProjector；Python contributor 和历史消费者按实际用途保留。
- 前置：R01、R18 的相关接口/测试就绪后接线

### R10 收敛 @ 候选控制器并保留结构化引用链
- 来源 D09、D17；成本 M，风险 中；工作线 B 输入与扩展
- 必要性：两个输入框重复维护候选异步超时、迟到响应和引用 identity，易出现一个入口漏接。
- 具体方案：把候选查询/取消/序号判定抽到 agent-react 的小型 controller 或 hook，输入 query、当前身份/topic、现有固定来源适配器，输出分组候选与 loading/error；HomeInput/ChatInput 共用。保留当前 hardcode 来源注册，结构化节点由 R02 持有，发送使用现有 kb_ids/topic_asset_refs，经现有 contributor 注入。只有完整采用 #3196 才改 wire 为 context_refs，本项不隐式开启其全部迁移。
- 不变量：慢来源不阻塞快来源；旧查询不能覆盖新结果；未传 KB 表示继承、空数组表示清除；发送时仍后端鉴权；候选 controller 不负责执行工具。
- 验收：两输入框同组输入、快速查询变化、来源失败、切身份/topic、取消及混合引用；不按 label 猜 ID，Context 正文边界不变。
- 退出/非目标：重复候选时序只有一个 owner；关联 #3196 但不声称该 BIG 全完成。
- 前置：R02、R03 的相关接口/测试就绪后接线

### R11 MCP 工具展示使用显式身份，退出 shell 词法反推
- 来源 D09；成本 M，风险 中；工作线 F Runtime Context
- 必要性：当前 MCP 原生目录已接入 root/child，真正待简化的是从 shell 命令猜 server/tool 身份。
- 具体方案：原生 MCP 使用冻结目录给出 server_id/tool_name/display_name，root/child、正常结果与 partial-provider-error 配对结果共用显式身份；未知目标与普通 Bash 不伪造归因。源码审计发现 CLI-only MCP Apps receipt 仍依赖命令入口验证，因此保留并隔离命名为 legacy_cli_source_for_command，既有 CLI UI/callback 行为不变；不为消灭 parser 强行新增 transport。详见 r11.md。
- 不变量：不移动凭据托管位置、不创建新认证；stdio 仍在沙盒，HTTP 现有 owner 保持；工具 schema 冻结与凭据刷新语义不变；不假定 #3202 缺接线。
- 验收：同名工具来自不同 server、参数管道/引号、普通 Bash 文本、root/child、历史回放与未知 metadata 兼容；secret 不进展示和日志。
- 退出/非目标：原生 MCP 身份由目录提供；现有 CLI-only MCP Apps 入口验证明确隔离，不能宣称全仓 parser 清零；#3201 全量连接器迁移不作为此项关闭门槛。
- 前置：R18 的相关接口/测试就绪后接线

### R12 按资源语义收敛会话访问规则与对拍样本
- 来源 D07；成本 M，风险 中；工作线 G 权限与并发
- 必要性：同语义判断在多处重复，但普通详情、列表、写入、敏感 payload 本来不同，不能合成一个宽泛 can_read。
- 具体方案：先冻结当前资源×owner/member/shared/outsider 的访问矩阵与错误隐藏策略，再在 host/Go 对应领域内共享同语义纯 predicate。REST/Socket 只负责身份解析与错误映射。legacy extra_info 的 project member 差异先保留并显式记为兼容差异，不能擅自扩权；只对语义确定相同的分支消重复。
- 不变量：payload 维持 owner-only/404；列表不自动获得分享会话；不新增跨进程鉴权 RPC、不改变权限配置。任何产品级扩权另需决定。
- 验收：同一安全样本覆盖 Python/Go、REST/Socket 与公开/内部资源；未知用户/删除会话/项目成员撤销；验证失败保持 fail closed。
- 退出/非目标：相同规则归一、合法差异明确；不能以所有状态码一样作为验收，也不把 legacy 差异误标修复。
- 前置：R18 的相关接口/测试就绪后接线

### R13 收窄 scheduler 恢复范围并修复可复现的 SQLite 竞争
- 来源 D19；成本 M，风险 高；工作线 G 权限与并发
- 必要性：scheduler 启动会全表标记 running 为 interrupted；SQLite 进程锁不能证明跨进程互斥，PG 已有锁无需重做。
- 具体方案：先用两个真实进程/独立连接构造最小复现。恢复只操作已确认失去 owner 的任务，复用现有 worker/run owner 与持久状态；优先单点恢复 owner/条件更新，不另造 lease 系统。端口分配使用一个数据库事务、条件 UPDATE 并检查 rowcount，失败重试重新选择；admin bootstrap 仅在可复现竞争时收进现有事务边界。PG advisory/row lock 保留。
- 不变量：新 worker 启动不能中断另一个活 worker 的任务；未知存活状态不能假定死亡；端口不能重复授予；不改用户授权规则，不自动回放副作用任务。
- 验收：两个 worker 一运行一启动、旧 owner 退出、重复恢复、两个进程同时分配端口/初始化；SQLite 必跑，PG 受影响路径用现有测试或真实实例；不靠长 sleep。
- 退出/非目标：确定缺陷有回归与最小修复；未复现的扫描线索记录排除证据，不扩成全锁重构。
- 前置：无，可并行

### R14 移出真实同步 IO 热点，保持事件循环所有权
- 来源 D21；成本 S–M，风险 中；工作线 A 后端退役
- 必要性：部分 async 入口同步查会话/DB；报告点名的 read_text/copytree/rmtree 已在线程中，不能机械修。
- 具体方案：对选中资源路由用可控慢存储证明 loop 被阻塞，提取最小同步读取闭包交给 asyncio.to_thread，并在闭包内建立/结束 DB session；把 create_task/asyncio 对象操作留在原 loop。复用现有 owner 校验结果，避免重复读取。仅纯同步且不调 loop 的端点可改 def。
- 不变量：权限检查先于数据操作；ContextVar/取消/DB session 线程边界明确；已有复制取消 drain 不变；不按‘没有 await’批改。
- 验收：慢 fake storage 与旁路 heartbeat 并发证明 loop 能前进；请求结果/权限失败与取消不变；resources.sync.ensure 仍在 running loop 创建任务。
- 退出/非目标：列出修复的具体热点和前后可重复观测，不宣称全站 p95 性能提升；不增加全仓 AST 硬禁令。
- 前置：R12 的相关接口/测试就绪后接线

### R15 Engine 查询服务显式窄依赖并退出 host 反向导入
- 来源 D14、D08；成本 M，风险 中；工作线 A 后端退役
- 必要性：RuntimeQueryServices 复制 Engine 大量 Any 私有字段，host 的标题收尾反向 import server.deps。
- 具体方案：以真实消费者为准定义小的依赖集合/Protocol，RuntimeQueryServices 显式接收 context loader、session lookup、配置快照等所需服务而非 Engine。server composition root 注入项目标题回调，host 不获取 server 全局 store；回调保留现有条件更新 CAS。绑定执行消费者继续用 runtime_for_session(session_id)，只迁本项触及入口，路径不承担身份。
- 不变量：不做 12 个 mixin 总重写，不仅加 getter 掩饰耦合；不覆盖用户已命名项目；runtime generation/closing binding 检查保留。
- 验收：无需构造几十私有属性即可独立测查询服务；host 无 server.deps 导入；标题空值/已命名/并发 CAS；bound runtime 的错误身份拒绝。
- 退出/非目标：删除选中反向依赖与 Engine 私有复制，保持 public behavior；全仓 session binding 迁移留待独立明确范围。
- 前置：R01、R09 的相关接口/测试就绪后接线

### R16 入口路由所有权显式化，补生产与开发契约对照
- 来源 D02、D06；成本 M，风险 中；工作线 H 入口与发布
- 必要性：生产 nginx、Go dev-fallback 与旧 cluster/mess 入口不同，直接删 Python handler 会破坏仍存消费者。
- 具体方案：以当前 Go 路由表及生成器为权威，把 method/path/query 特例与 owner 明确在已有结构中；测试解析真实 nginx include，与 dev fallback 对拍。明确 q 搜索、turn-index 仍由 Python 服务，先消重复路由声明/失效说明，不假称已迁 Go。cluster/mess 保留兼容并补显式拓扑说明/检测；是否下线需实际使用证据，不默认删除。
- 不变量：/api/version 继续公开；/internal 不从公开入口暴露；认证、错误形态、session owner 不改变；不新造通用网关。
- 验收：表驱动覆盖公开 version、普通 session、q 搜索、turn-index、WebSocket、internal 禁止访问、未匹配 fallback；使用实际生成配置而非手写测试副本。
- 退出/非目标：生产/开发/legacy 的 ownership 一目了然且有对照；只对确认零消费者重复 handler 做后续删除，不要求迁完整 Socket.IO。
- 前置：无，可并行

### R17 对齐 BA/runner 发布配置并提取重复构建步骤
- 来源 D06、D26；成本 S–M，风险 中；工作线 H 入口与发布
- 必要性：实际 b80 runner 回调公开 8020 与 final nginx /internal 404 不匹配；镜像与配置组合必须可验证，重复 native 构建块会放大漂移。
- 具体方案：在配套部署定义中给 runner 配置可达的 BA 内部地址，公开入口继续拒绝 /internal；版本 manifest 明确 BA/runner revision、架构、内部端口与 workspace 挂载的一致组合。沿既有构建脚本抽一段重复 native 预编译步骤，正式/dev 仅调用同一实现，tag/registry/权限仍各归原 workflow。旧分支缺脚本时保留已有 Docker 编译回退。
- 不变量：不改生产机器、不自动发版/打 tag/部署；不为通内部回调放开公开安全路由；本地 cicd/Dockerfile 仍有消费者，保留。
- 验收：静态配置+容器 smoke 验证 runner 内部请求成功、公开 internal 404、同一 workspace；构建脚本分支测试包含旧线回退与 cache miss；不把打包通过当升级/回退通过。
- 退出/非目标：代码与配套 PR 的组合证据完整；Related to #3147，正式安装升级验收仍独立，不重开 #3143。
- 前置：R16 的相关接口/测试就绪后接线

### R18 跨语言共享少量行为 fixture，保护 Context 与事件语义
- 来源 D03、D10；成本 M，风险 低；工作线 F Runtime Context
- 必要性：Go/Python/TS 同语义边界需要可执行约束；已有生成与 parity 基础，应扩展而非另建平台。
- 具体方案：复用现有 fixture owner/格式，加入小型完整输入与预期的 Context 三态/压缩恢复、事件终态/子回路和首发选项样本。每种语言通过真实公开处理入口读取相同样本，比较规范化后的产品语义；只允许 token 增量合并等已明确差异，不抹掉顺序/身份。测试 helper 按实际共享提取，不搬整个 tests 目录。
- 不变量：Go OnEventWithError 仍用于历史回放，不能当死代码删；UI 投影与模型 Context 的不同输出分别断言；fixture 不含真实 secret/用户数据。
- 验收：至少一个字段删除、事件乱序/重复终态和 Context Unavailable mutation 能使相应测试失败；既有 parity CI 继续运行；离线可重复。
- 退出/非目标：选中边界有同一组输入和明确预期；不宣称实现三语言万能统一投影。
- 前置：无，可并行

### R19 扩展行为测试进入 CI，减少源码形状断言
- 来源 D25、D27；成本 S–M，风险 低；工作线 C 文档与构建
- 必要性：扩展已有 auth/window/takeover 行为测试，CI job 却只 build；源码 regex 易让重构红而字段丢失绿。
- 具体方案：为现有快 unit 集合定义明确 script，接入现有 extension job；真实 browser tests 分组，不混进无浏览器单元阶段。复用 R03 的首发/后续 payload 与窗口控制行为测试，删除被它们替代的对应 regex。local_check 与 CI 对该检查调用同一脚本，保留当前分片/collection 与 native 验证。
- 不变量：不吞测试失败、不把 filter 无匹配当通过；不全量搬451个测试或手改 .test_durations；不依赖网络/固定端口。
- 验收：故意遗漏 kbIds 或破坏窗口归属必红；仅函数搬动不红；列明实际执行的测试数量和 browser 未覆盖项；相关 build/typecheck。
- 退出/非目标：扩展变更持续得到真实边界行为门禁；不把 mock 通过写成真实浏览器验收。
- 前置：R03 的相关接口/测试就绪后接线

### R20 明确配置与依赖所有权，保护可打包消费者
- 来源 D24、D27；成本 S–M，风险 低；工作线 D SDK 纯逻辑
- 必要性：Web 直接消费 React Query 却借根依赖，部分配置默认值/文档来源不清；不能机械统一 TS5/7。
- 具体方案：把已确认直接消费的依赖声明放回 Web 包，版本不升级；核对根真实消费者后再移除对应运行依赖。保留 TS5 compiler API 与 native7 类型检查分工并写清理由。对 BA/runner 共同使用的本期配置（内部地址、workspace、runner 开关）建立小型来源/default 清单，复用 config.Load 和现有 Python settings，删同项重复解析，不重构177个变量。用实际 tarball 的离线消费者检查公开及第一方必需出口、CSS、strict/skipLibCheck=false 完整声明图；保留声明真正依赖的锁定版本闭包，明确消费者 Node ambient types，避免 workspace 兜底。详见 r20-package-ownership.md。
- 不变量：不改变默认值/环境优先级、凭据或网络权限；不把 internal 出口冻结成公共 API；不全仓格式化或升级工具链。
- 验收：frozen-lockfile 安装、受影响 app build/typecheck；pack 后消费者不依赖 workspace源码/根幽灵依赖；配置 unset/empty/explicit 语义一致，API报告和轻量包体门禁。
- 退出/非目标：选中依赖/配置有唯一明确 owner 和消费证据；没有确认的广泛卫生改造不纳入。
- 前置：R05、R06 的相关接口/测试就绪后接线


## 并行执行与集成
先并行 R01/R02/R03/R04/R05/R06/R13/R16/R18 中互不重叠的项，按可用执行槽轮转；依赖是接口就绪条件，不要求无关项等待。
- 同一文件同一时间一个写入者；独立 worktree；共享 CI、AGENTS/CLAUDE、lockfile 由集成负责人串行合入
- R01→R09→R15；R18 为 R09/R11/R12 提供 fixture 边界；R12→R14
- R02/R03→R10；R03→R19；R16→R17；R05/R06→R20
- R07/R08 各自独立，但文档与公共类型变更通过集成负责人协调
- 默认一个子项一个实现 commit，整体同一非 draft PR；若需要独立回滚/发布，再明确调整 PR 边界。不会为并行而让20项各开一个冲突 PR
- 每个 commit 记录实现位置、相关测试与未覆盖项，整体验收在集成提交中归档

## 没有采纳的大范围动作
不做完整 Socket.IO 迁 Go（D05）、全局 pycompat（D11）、纯按行数拆 chat/Run/巨型文件（D12/D13/D16）、通用服务 supervisor（D15）、全量 SQLite→Alembic（D20）；这些成本/风险高于当前证据收益。
D03 采用共享契约及 root/child Context owner，不宣称所有投影归一种语言。
D09 本期不自动完成整个 #3196/#3201；D22 不删 ship_attack/历史会话兼容；D25 不批量搬测试；D26 不删仍供本地构建使用的 Dockerfile；D27 不机械统一 TS5/7；D28 不批量关闭旧 issue。

## 整体完成条件
- [ ] 20 个原生子 issue 已建立并逐项有具体方案、前置、验收和退出边界
- [ ] 每项实际代码与消费者接线完成，证据记录到对应子项
- [ ] 最终集成 head 的相关 Python/Go/TS 测试、生成漂移、构建/API/bundle 检查完成；失败归因，未测明确披露
- [ ] 代表性组合：输入历史→首次/后续发送→Context；root/child→压缩恢复→历史；多worker恢复→资源隔离；开发/生产路由→内部runner可达
- [ ] 当前 head review/CI/冲突处理完成，PR 对完整实现的子项逐条 Closes；父项只在本期20项达成后关闭
此 issue 尚为实施中，未声称任何新重构已完成或已部署。

## 子项追踪
- [ ] #3241 R01 退役 Python 循环残留，让测试覆盖真实 Go 执行路径
- [ ] #3242 R02 输入历史保存 EditorJSON，完整保留引用身份
- [ ] #3243 R03 扩展首条和后续消息共用完整发送契约
- [ ] #3244 R04 修正活跃架构知识并缩短 user-browser Skill 入口
- [ ] #3245 R05 协议类型生成改成单向输入，支持冷启动重建
- [ ] #3246 R06 删除 Web 与 SDK 已确认相同的纯聊天工具函数
- [ ] #3247 R07 完整退出自定义 QuickScenario 链路
- [ ] #3248 R08 退出 BLADE_SKILL_PATHS 与旧技能源同步机制
- [ ] #3249 R09 root 与 child 共用 Go Context 投影决策
- [ ] #3250 R10 收敛 @ 候选控制器并保留结构化引用链
- [ ] #3251 R11 MCP 工具展示使用显式身份，退出 shell 词法反推
- [ ] #3252 R12 按资源语义收敛会话访问规则与对拍样本
- [ ] #3253 R13 收窄 scheduler 恢复范围并修复可复现的 SQLite 竞争
- [ ] #3254 R14 移出真实同步 IO 热点，保持事件循环所有权
- [ ] #3255 R15 Engine 查询服务显式窄依赖并退出 host 反向导入
- [ ] #3256 R16 入口路由所有权显式化，补生产与开发契约对照
- [ ] #3257 R17 对齐 BA/runner 发布配置并提取重复构建步骤
- [ ] #3258 R18 跨语言共享少量行为 fixture，保护 Context 与事件语义
- [ ] #3259 R19 扩展行为测试进入 CI，减少源码形状断言
- [ ] #3260 R20 明确配置与依赖所有权，保护可打包消费者

