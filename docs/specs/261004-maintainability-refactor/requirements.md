# 20项高性价比重构需求

追踪：#3240。基线：5b68dc4a90c374af28b086e1271f3b572b9dfa92。

目标：减少重复来源、无效路径和隐式依赖，保留现有产品边界；详细方案由 Picker 制定。

## R01 退役 Python 循环残留，让测试覆盖真实 Go 执行路径

作为维护者，需要解决：当前已切到 Go runner，旧 hooks/retry 仍导入不存在的符号，open_step 只被旧测试使用，继续维护会给出错误的验收信号。

当本项实现进入正式调用路径时，系统应满足：保留 ManualCompactionConflictError、contributor 单测、历史读取与脱敏、Go 写入锁和终态语义；不复活旧 Python 循环满足测试。

验收标准：旧符号生产引用清零；默认 pytest collection 不再加载失效导入；Context 相关 Go/Python 回归通过，包含压缩后重建和加载失败；PR 列出每项旧断言的新归属。

非目标/关闭边界：删除的代码必须有消费者核查；没有迁移价值的纯旧实现测试可以删除并说明。非目标：删除所有 Python 投影、全仓 deadcode 自动清理。

## R02 输入历史保存 EditorJSON，完整保留引用身份

作为维护者，需要解决：已复现同名与名称前缀重叠的知识库在历史召回时丢失 ID，根因是从显示文字反推引用。

当本项实现进入正式调用路径时，系统应满足：保持 50 条上限、身份/会话隔离与现有草稿语义；用户手打 @文本不能自动获得引用身份；切换 topic 时不复用旧 topic asset。

验收标准：两种输入框共用 round-trip 场景：同名不同 ID、前缀重叠、重复提及、多行、KB+topic 混合、纯文本 @、旧格式、非法 JSON、切 topic；发送前后 ID 完全一致。

非目标/关闭边界：历史恢复不再根据名称重建身份；不改服务器历史，不造 mention registry，不破坏既有公共导出。

## R03 扩展首条和后续消息共用完整发送契约

作为维护者，需要解决：首发路径目前只传 model，丢失 kbIds/topicAssetRefs/thinkingOverride/reasoningLevel；后续走完整 SDK 契约。

当本项实现进入正式调用路径时，系统应满足：不绕过后台控制权、暂停和归属检查；正文与 Context 分开；取消侧栏观察不随意停止已接受的 run；不扩大 REST 权限。

验收标准：同一输入首次/第二次 payload 的 model、thinking_override、reasoning_level、kb_ids、topic_asset_refs 一致；创建一次、失败可重试；控制暂停/标签移出/侧栏关闭与 resume/AskUserAnswer 回归。

非目标/关闭边界：普通首发退出窄化分支；保留浏览器特有生命周期。与 R19 的测试接线分工：本项写行为测试，R19 接 CI。

## R04 修正活跃架构知识并缩短 user-browser Skill 入口

作为维护者，需要解决：user-browser 加行号后 23,235 字符超过 Read 20,000 阈值；部分当前入口文档仍描述旧运行时和两套完整聊天 UI。

当本项实现进入正式调用路径时，系统应满足：不弱化安全与授权规则；不改业务提示目标；sandbox-browser 当前未超标，不能凭旧数字一起大改。

验收标准：入口格式化长度小于 20,000 且 references 链接存在；关键授权内容迁移前后逐项核对；真实源码路径/模块归属核对。文案不机械堆单测。

非目标/关闭边界：一次 Read 能完整读入口；保留历史背景。非目标：批量关闭旧 issue、重写所有 Skill、按年龄删除 spec。

## R05 协议类型生成改成单向输入，支持冷启动重建

作为维护者，需要解决：生成器读取上次输出里的 manual overrides，冷生成会丢失 ASR 的对象输入形式，现有热生成 drift check 可能检测不到。

当本项实现进入正式调用路径时，系统应满足：保留 ArrayBuffer、Uint8Array、{pcm, request_id} 三种输入；不新建全仓 schema 平台或更换生成器，不夹带公共 API 破坏。

验收标准：无旧输出、有旧输出、连续两次生成字节一致；现有 gen:types:check 和 api:check；三种 ASR 形态类型检查。

非目标/关闭边界：删去读旧产物路径，冷构建可重现；无真实发布步骤。

## R06 删除 Web 与 SDK 已确认相同的纯聊天工具函数

作为维护者，需要解决：8 个 message helper 函数体相同，computer-command 去注释后相同；维护副本没有独立产品价值。

当本项实现进入正式调用路径时，系统应满足：函数行为、异常、数组顺序和附件形态不变；内部调试日志 API 不进入公开 SDK；不因去重引入首屏重包。

验收标准：共享样本覆盖文本、附件、图像、子循环分组和 computer launch 判定；Web/SDK typecheck、相关 unit 与生产 bundle 检查。

非目标/关闭边界：已证明相同的逻辑只有一个实现；未证明无用的 file-tree 等不顺手删。

## R07 完整退出自定义 QuickScenario 链路

作为维护者，需要解决：承接 #2670 已有退役方向，避免继续修理不生效的自定义常用语功能。

当本项实现进入正式调用路径时，系统应满足：不删除用户磁盘/数据库旧数据，数据可留存但不再执行；保留普通输入与合理的内置建议；不处理 ship_attack/旧会话目录。

验收标准：Web/SDK 首页与会话无残留自定义入口；旧导入包可读且不执行旧脚本；启动不再依赖场景文件；相关 REST/SDK 契约明确兼容结果。

非目标/关闭边界：产品与执行链都退出，无隐形后台执行；现存 #2670 以 Related to 关联，完全覆盖后再使用关闭关键字。

## R08 退出 BLADE_SKILL_PATHS 与旧技能源同步机制

作为维护者，需要解决：承接 #2788，去除本地多源注入/resync/.sandbox-skill-sources 准备的额外生命周期。

当本项实现进入正式调用路径时，系统应满足：不自动删用户技能源目录、不把配置错误静默吞掉；现有会话快照继续可读；沙盒/daemon 来源一致。

验收标准：未设置/空/非空环境变量；新旧会话 Skill 快照、Hub 下载、内置 Skill 可用；多 worker 不再准备旧共享目录；消费者检索清零。

非目标/关闭边界：旧变量仅保留显式拒绝/迁移提示，非空错误可行动；文档与部署示例同步，不牵连其它 Skill 系统。

## R09 root 与 child 共用 Go Context 投影决策

作为维护者，需要解决：root 已由 Go 决定 Context 记录，child-spec 仍在 Python 投影并交付 messages+records，产生两个决策拥有者。

当本项实现进入正式调用路径时，系统应满足：Unavailable 保留上次有效值，Absent 才清除；冻结为空仍是合法快照，不因续跑重载来源；凭据不落盘；用户正文不混入系统 Context。

验收标准：用 R18 样本覆盖 root/child 的一次注入、更新/删除、Unavailable、压缩后完整重建、重启续跑与父子隔离；已有 runner Context suite。

非目标/关闭边界：child 执行不再调用 Python ContextProjector；Python contributor 和历史消费者按实际用途保留。

## R10 收敛 @ 候选控制器并保留结构化引用链

作为维护者，需要解决：两个输入框重复维护候选异步超时、迟到响应和引用 identity，易出现一个入口漏接。

当本项实现进入正式调用路径时，系统应满足：慢来源不阻塞快来源；旧查询不能覆盖新结果；未传 KB 表示继承、空数组表示清除；发送时仍后端鉴权；候选 controller 不负责执行工具。

验收标准：两输入框同组输入、快速查询变化、来源失败、切身份/topic、取消及混合引用；不按 label 猜 ID，Context 正文边界不变。

非目标/关闭边界：重复候选时序只有一个 owner；关联 #3196 但不声称该 BIG 全完成。

## R11 MCP 工具展示使用显式身份，退出 shell 词法反推

作为维护者，需要解决：当前 MCP 原生目录已接入 root/child，真正待简化的是从 shell 命令猜 server/tool 身份。

当本项实现进入正式调用路径时，系统应满足：不移动凭据托管位置、不创建新认证；stdio 仍在沙盒，HTTP 现有 owner 保持；工具 schema 冻结与凭据刷新语义不变；不假定 #3202 缺接线。

验收标准：同名工具来自不同 server、参数管道/引号、普通 Bash 文本、root/child、历史回放与未知 metadata 兼容；secret 不进展示和日志。

非目标/关闭边界：原生 MCP 身份由冻结目录提供；真实消费者仍需的 CLI-only MCP Apps 命令入口验证隔离保留，不宣称 parser 全清零。#3201 全量连接器迁移不作为此项关闭门槛。

## R12 按资源语义收敛会话访问规则与对拍样本

作为维护者，需要解决：同语义判断在多处重复，但普通详情、列表、写入、敏感 payload 本来不同，不能合成一个宽泛 can_read。

当本项实现进入正式调用路径时，系统应满足：payload 维持 owner-only/404；列表不自动获得分享会话；不新增跨进程鉴权 RPC、不改变权限配置。任何产品级扩权另需决定。

验收标准：同一安全样本覆盖 Python/Go、REST/Socket 与公开/内部资源；未知用户/删除会话/项目成员撤销；验证失败保持 fail closed。

非目标/关闭边界：相同规则归一、合法差异明确；不能以所有状态码一样作为验收，也不把 legacy 差异误标修复。

## R13 收窄 scheduler 恢复范围并修复可复现的 SQLite 竞争

作为维护者，需要解决：scheduler 启动会全表标记 running 为 interrupted；SQLite 进程锁不能证明跨进程互斥，PG 已有锁无需重做。

当本项实现进入正式调用路径时，系统应满足：新 worker 启动不能中断另一个活 worker 的任务；未知存活状态不能假定死亡；端口不能重复授予；不改用户授权规则，不自动回放副作用任务。

验收标准：两个 worker 一运行一启动、旧 owner 退出、重复恢复、两个进程同时分配端口/初始化；SQLite 必跑，PG 受影响路径用现有测试或真实实例；不靠长 sleep。

非目标/关闭边界：确定缺陷有回归与最小修复；未复现的扫描线索记录排除证据，不扩成全锁重构。

## R14 移出真实同步 IO 热点，保持事件循环所有权

作为维护者，需要解决：部分 async 入口同步查会话/DB；报告点名的 read_text/copytree/rmtree 已在线程中，不能机械修。

当本项实现进入正式调用路径时，系统应满足：权限检查先于数据操作；ContextVar/取消/DB session 线程边界明确；已有复制取消 drain 不变；不按‘没有 await’批改。

验收标准：慢 fake storage 与旁路 heartbeat 并发证明 loop 能前进；请求结果/权限失败与取消不变；resources.sync.ensure 仍在 running loop 创建任务。

非目标/关闭边界：列出修复的具体热点和前后可重复观测，不宣称全站 p95 性能提升；不增加全仓 AST 硬禁令。

## R15 Engine 查询服务显式窄依赖并退出 host 反向导入

作为维护者，需要解决：RuntimeQueryServices 复制 Engine 大量 Any 私有字段，host 的标题收尾反向 import server.deps。

当本项实现进入正式调用路径时，系统应满足：不做 12 个 mixin 总重写，不仅加 getter 掩饰耦合；不覆盖用户已命名项目；runtime generation/closing binding 检查保留。

验收标准：无需构造几十私有属性即可独立测查询服务；host 无 server.deps 导入；标题空值/已命名/并发 CAS；bound runtime 的错误身份拒绝。

非目标/关闭边界：删除选中反向依赖与 Engine 私有复制，保持 public behavior；全仓 session binding 迁移留待独立明确范围。

## R16 入口路由所有权显式化，补生产与开发契约对照

作为维护者，需要解决：生产 nginx、Go dev-fallback 与旧 cluster/mess 入口不同，直接删 Python handler 会破坏仍存消费者。

当本项实现进入正式调用路径时，系统应满足：/api/version 继续公开；/internal 不从公开入口暴露；认证、错误形态、session owner 不改变；不新造通用网关。

验收标准：表驱动覆盖公开 version、普通 session、q 搜索、turn-index、WebSocket、internal 禁止访问、未匹配 fallback；使用实际生成配置而非手写测试副本。

非目标/关闭边界：生产/开发/legacy 的 ownership 一目了然且有对照；只对确认零消费者重复 handler 做后续删除，不要求迁完整 Socket.IO。

## R17 对齐 BA/runner 发布配置并提取重复构建步骤

作为维护者，需要解决：实际 b80 runner 回调公开 8020 与 final nginx /internal 404 不匹配；镜像与配置组合必须可验证，重复 native 构建块会放大漂移。

当本项实现进入正式调用路径时，系统应满足：不改生产机器、不自动发版/打 tag/部署；不为通内部回调放开公开安全路由；本地 cicd/Dockerfile 仍有消费者，保留。

验收标准：静态配置+容器 smoke 验证 runner 内部请求成功、公开 internal 404、同一 workspace；构建脚本分支测试包含旧线回退与 cache miss；不把打包通过当升级/回退通过。

非目标/关闭边界：代码与配套 PR 的组合证据完整；Related to #3147，正式安装升级验收仍独立，不重开 #3143。

## R18 跨语言共享少量行为 fixture，保护 Context 与事件语义

作为维护者，需要解决：Go/Python/TS 同语义边界需要可执行约束；已有生成与 parity 基础，应扩展而非另建平台。

当本项实现进入正式调用路径时，系统应满足：Go OnEventWithError 仍用于历史回放，不能当死代码删；UI 投影与模型 Context 的不同输出分别断言；fixture 不含真实 secret/用户数据。

验收标准：至少一个字段删除、事件乱序/重复终态和 Context Unavailable mutation 能使相应测试失败；既有 parity CI 继续运行；离线可重复。

非目标/关闭边界：选中边界有同一组输入和明确预期；不宣称实现三语言万能统一投影。

## R19 扩展行为测试进入 CI，减少源码形状断言

作为维护者，需要解决：扩展已有 auth/window/takeover 行为测试，CI job 却只 build；源码 regex 易让重构红而字段丢失绿。

当本项实现进入正式调用路径时，系统应满足：不吞测试失败、不把 filter 无匹配当通过；不全量搬451个测试或手改 .test_durations；不依赖网络/固定端口。

验收标准：故意遗漏 kbIds 或破坏窗口归属必红；仅函数搬动不红；列明实际执行的测试数量和 browser 未覆盖项；相关 build/typecheck。

非目标/关闭边界：扩展变更持续得到真实边界行为门禁；不把 mock 通过写成真实浏览器验收。

## R20 明确配置与依赖所有权，保护可打包消费者

作为维护者，需要解决：Web 直接消费 React Query 却借根依赖，部分配置默认值/文档来源不清；不能机械统一 TS5/7。

当本项实现进入正式调用路径时，系统应满足：不改变默认值/环境优先级、凭据或网络权限；不把 internal 出口冻结成公共 API；不全仓格式化或升级工具链。

验收标准：frozen-lockfile 安装、受影响 app build/typecheck；实际 tarball 的 JS/CSS 与完整 strict 声明图不依赖 workspace 源码/根幽灵依赖；显式说明 Node 类型环境；当前工具打包旧维护线仍可沿旧契约执行。配置 unset/empty/explicit 语义一致，API报告和轻量包体门禁。

非目标/关闭边界：选中依赖/配置有唯一明确 owner 和消费证据；没有确认的广泛卫生改造不纳入。

