# CLAUDE.md

写给在本仓库工作的 AI 编码智能体。

**这份文件只记录两类内容：这个项目是什么，以及那些违反了会静默出错、光读代码读不出来的边界。**
凡是 grep 一下就能确认的（目录结构、包名、路由、命令清单、工具配置），一律不写在这里——写了就会腐烂，腐烂的规则比没有规则更糟。

## 这个项目是什么

Blade Agent 是一个 Agent-native 产品。UV workspace monorepo，Python 三层业务服务 + Go 网关/runner/CLI + pnpm 前端：

```
core (协议、事件与工具契约，无上游依赖)
  ↑
host (领域能力与业务门面：会话、Context 来源、提示词、技能、平台工具、记忆)
  ↑
server (FastAPI + Socket.IO 业务传输与 runner 内部查询)
  ↕ REST + WebSocket
web (React 19 + Vite)

ba (Go 网关与独立 runner：公网入口、智能体循环、持锁历史写入与历史投影；保留的 Python 业务路由交给 uvicorn)
builtin/clis/blade-cli (Go CLI，编译进沙盒镜像，智能体在沙盒里通过 REST 调用 server)
apps/personal-agent 是独立个人助手应用，服务/数据/镜像独立；通过 web/packages/agent-client 的公开 SDK 使用 BA。改 PA 时同时查 SDK 与 BA 对应实现，局部约定见 apps/personal-agent/AGENTS.md。
另有沙盒内 Go daemon：browserd（Chrome 画面镜像）
```

当前执行循环与压缩机制由 `ba/internal/runner/` 拥有，历史查询/投影由 `ba/internal/host/` 提供；Python 提供业务、Context 原子来源、平台工具与 runner 内部查询，不再拥有主执行循环。运行时拆分与边界见 [设计](docs/specs/260929-agent-runtime-split/design.md) 及同目录实现记录。开发端口以 `start_server.sh` 为准：默认公网 Go 网关 8020、Python 18020、Go 内部服务 18021、runner 指标 18122、诊断 pprof 18123。这些是开发拓扑，不代表正式部署的 nginx/容器地址。 生产由 nginx 分流，入口所有权见 [Go 入口路由边界](ba/internal/server/README.md)；公开 `/api/version`、Go 会话搜索/turn-index 与公开 internal 阻断边界都需保持。

三个 Python 模块通过 namespace package `blade_agent` 共享命名空间——`blade_agent/` 目录下**没有** `__init__.py`，这是故意的，不要补。

内置资源统一放仓库根目录的 `builtin/`（`builtin/skills/`、`builtin/clis/`、`builtin/templates/`）。通用内置插件扫描机制已删除（#2641），普通插件来源仍只有商店一条。内置插件仅限[随镜像发布的具名清单](builtin/plugins/packages.json)，其中公文校对由用户手动启用，Word 默认普通预览。[知识库](docs/specs/261029-builtin-knowledge-library/design.md)保留管理入口并对接现有 Hub，不恢复旧聊天协议或另存知识库数据。连接器使用独立的 builtin/connectors/ 与用户 .blade/connectors/ 来源，不写插件安装表。

- **目标用户是财务、法务、市场、产品经理等非技术人员**。UI、功能命名、提示文案一律用业务语言，不要技术术语和开发者视角。
- **支持两类部署环境：离线断网的计划部署，以及可访问公网的联网部署。** 产品核心运行链路不得默认依赖公网；需要联网的能力（例如用户行为埋点）应支持按部署环境启用或关闭，且不能影响离线部署。
- **智能体始终运行在沙盒。** Daemon 仅提供其他机器上的命令、文件和终端能力，不承载智能体会话；不要恢复运行环境选择或 Daemon/native 智能体兼容分支。
- 本项目开发者不是英语母语者：代码命名、注释、文档优先用清晰常见的英文词汇，避开生僻或过度学术化的单词。

## 设计不变量

### Agent-native

> **Context, not control.**

智能体不是被后端工作流驱动的被动执行器，而是完成大部分需要理解上下文和灵活判断的业务逻辑的主体。后端只负责必须确定性保证的平台能力。下面每一条都是这句话的展开——拿不准某个设计该不该做时，先问它是在给智能体更好的上下文，还是在替它做决定。

注意这是**架构和评审原则，不是产品口号**：不要把这句话注入 Role Prompt、Solution 提示词或任何面向用户的文案（#1383）。

- 运行时信息必须通过标准 Context contribution 注入并交由 ContextProjector 去重；禁止把提示词拼进用户输入。可增量表达的状态使用 `form="diff"`，无变化时不产生新注入。单次执行（run）期间 `SystemPrompt` 保持固定，工具循环中途不重算或改写 `system` 消息，动态变化统一走既有的 ContextProjector。

- 把智能体当作**可信但会犯错的协作者**，不是会主动绕过规则的攻击者。工作方法和误操作风险用提示词、Skill、工具反馈和可恢复检查解决；只有跨用户隔离、鉴权与密钥、任意代码执行边界、数据不可逆损坏这四类平台安全不变量，才用强制权限和服务端隔离。
- **禁止用无关的历史残留或假想风险阻断正常能力。** 新增拒绝执行、强制重建等检查，必须说明它保护哪个真实不变量，以及不检查会怎样破坏当前操作；仅因配置不再使用或环境不够“干净”不得拦截。Bad case：#3503 下线电脑镜像后，仅因旧沙盒残留 `9224` 端口映射就拒绝所有 Bash 调用，迫使用户重建环境，甚至误走清空个人数据的重置；端口残留并不妨碍命令执行。下线能力应停止新增和使用该能力，不能连带阻断无关任务。
- 智能体处理的外部内容和执行的项目代码仍是不可信输入，沙盒、租户隔离、权限边界继续适用。
- 业务策略和可灵活调整的执行顺序，用 Solution/角色提示词、Skill 和工具语义表达。不要为了让智能体走固定步骤而增加后端编排、状态机或重复的会话生命周期。
- 发现智能体偶尔选了不同路径时，先改提示、环境反馈和工具设计，不要加服务端分支去强制它。
- 通用能力（文档处理、数据分析、媒体转换）优先预装成熟的独立 CLI 让智能体直接调用，不要在 `blade` 下重复实现解析器、查询引擎或纯透传包装。什么该进 `blade`、什么不该，判据见下面「平台边界」。
- 一项选择会显著影响架构、产品边界、安全或数据语义，且无法从现有需求可靠判断时，先跟用户确认边界，不要直接堆代码；普通实现细节自行判断并推进。

### PA 主链路验收

跨 PA、SDK、BA 的修改必须守住 [#4132](https://github.com/blade-hq/blade-agent/issues/4132) 的 I1–I5：输入实际进入 runner 且重试不重复消费（I1）；运行、提问与恢复期间后续输入仍可按既有语义继续（I2）；工具路由及消息/附件持久发布可用（I3）；实时、历史与恢复对执行/压缩终态一致（I4）；结果按持久请求、执行和问题身份归属（I5）。PA 产品语义见 [PA 约定](apps/personal-agent/AGENTS.md)，不能在 PA 复制 SDK/BA 的机制。

修改前列明触达的不变量和消费方；review 提供对应测试或操作证据，未触达项简述原因。共享行为须检查内置 Web、扩展、嵌入宿主及实时/历史路径。HTTP 成功、入队、sent、stop ACK 或当前空闲不能替代指定输入被消费及指定执行结束的证据。主链路整体验收必须穿过真实可靠存储、runner 和工具路由，回到 PA 持久时间线，并证明下一条输入可继续；两边各自 mock 的测试不能拼成端到端通过。违反不变量不能仅凭局部测试通过合入，不设置工作耗时或反馈时限。

### 性能

- **Go 接口尽量在 Go 内完成处理，避免再调用 Python。** 只把入口搬到 Go、实际工作仍转发给 Python，性能瓶颈仍会留在 Python。确实需要调用 Python 时，应说明必要性及其对请求链路和 Python 负载的影响。
- **每次涉及 Python 的 Code Review，都必须严格检查是否拖慢 Python 协程的 event loop。** 当前 Python 协程的 event loop 已经负载较重，新增逻辑要避免增加热路径耗时或阻塞事件循环，尤其注意同步 IO、重复计算和额外的串行等待。涉及热路径的改动应提供有针对性的性能证据，不能只凭功能测试通过就认定没有性能回退。
- **首屏体积与切换连续性必须同时成立。** 不得通过取消页面/重面板的按需加载，或启动时预热全部页面，来消除切换闪烁。已显示内容切换时保持外壳和原内容，首次深链无旧内容时可用局部骨架；修改加载方式必须同时验证生产构建的冷启动与冷缓存切换，不能只看开发服务器效果。
- **写了动态 import 不代表重库已经离开首屏。** 任一静态消费入口（包括移动端、关闭的弹窗、聚合导出）都可能重新把依赖拉进入口。新增重能力或修改分包时，检查所有消费入口、产物递归静态依赖/modulepreload 和浏览器实际请求；总 dist 体积通过不能代替首屏验证，直接使用该能力的页面允许加载对应资源。
- **内置 Web 固定使用同源后端，启动保留身份依赖。** 不得重新加入登录页/设置页后端选择，或通过 URL、浏览器存储、前端配置恢复地址覆盖；开发代理和独立 SDK/扩展的服务器配置不受此限制。Web 不等待 settings 决定鉴权地址；身份确认后再加载用户数据和启用相应连接，不得把身份回退或故障重试当作重复请求删除。非必要配置不得阻塞挂载，后台加载必须让消费方响应结果；过时请求不得写回新身份。

### 兼容性

- **不要默认支持向前兼容**。历史数据、历史会话、旧接口、旧配置、旧行为的兼容需求，都要先跟用户确认。确认要做之后，优先选只升级镜像版本就生效的方案，避免新增环境变量（部分既有部署无法人工调整配置）。
- **沙盒运行时能力只面向沙盒实现。** 远程电脑工具按 Daemon 的命令、文件和终端契约独立实现，不把 Daemon 当作另一种智能体运行环境。
- **SDK 连接不按版本号拒绝。** 旧 SDK 使用 `event_format=raw`，公共网关保留旧内容、快照和聊天终态投影；新构建 SDK 显式请求 `log`，保留持久日志游标与增量语义。两代首订阅可能同形，不能靠 SDK 自报版本猜格式；已发布的旧 raw 客户端不具备 log 的完整续传保证。受支持旧参数的等价映射与明确拒绝边界见 [兼容设计](docs/specs/261118-sdk-beta4-compatibility/design.md)。**禁止新增任何版本校验**——包括版本相等校验、滚动最低版本、独立握手协议版本、SDK 预检 Server 版本、面向未来的通用协商机制。构建脚本和 CI 也不得再比较各处 package.json 与 SDK 自报版本。

## 做决定的方式

模块决策的背景见对应记录或 PR。本文件记录跨模块的长期约定。

### 文档与代码的唯一出处

- **历史 spec 保存当时的目标、决策和验收记录。** `docs/specs/`、`web/docs/specs/`、RFC、设计探索与带日期的测试/事故记录均保留其历史语境。当前行为以代码为准；后续决策引用原记录并说明取代关系。
- **实现事实以代码为唯一出处。** 模型清单、默认值、字段、路由和调用流程直接链接到定义；完整参考表从定义生成。
- **文档记录代码无法表达的原因。** 局部原因放代码旁注释；跨模块决策记录问题、约束、选择、放弃的方案及代价。已有 spec/PR 记录的内容直接链接；原因尚待查证时标明未知。
- **一个决策保留一个出处。** 跨模块规则放本文件，模块独有的取舍放模块旁，README 按需链接。决策写清适用条件，条件改变时重新讨论。
- **使用指南写步骤和示例，测试写可观察的验收结果。** API 签名报告等生成文档通过生成器更新。Skill、模板和测试夹具按其执行语义维护。
- 修改代码时检查相关注释与使用指南；决策、使用方式或适用条件改变时，更新对应说明。

### 平台与共享能力

- **基础 UI 交互尽量使用成熟主流组件，不要重复手写。** 优先复用仓库已有的 shadcn/ui、Radix 组件；弹窗、菜单、提示框等通用交互由组件库负责焦点、键盘、关闭和定位。业务组件在这些基础上组合，确有现成组件无法满足的需求时再自行实现。

- **平台提供通道，不改写用户和开发者的东西。** 端口按原样映射，不注入 env 文件、不包装开发服务器命令（#1457）；开发者的业务 CLI 用他们自己声明的命令名装进沙盒 `PATH`，不包装成 `blade` 子命令（#1424）；Git SSH 地址原样传给 `git clone`，凭据由用户自己配（#1383）。这也是"`blade` CLI 该不该收这个能力"的判据——平台自己的能力可以进，把用户或开发者的东西包一层不行。
- **新增系统级工具优先使用 lazy tool 模式，通过 `lazy_tool_search` 暴露参数、`lazy_tool_run` 调用，不默认在 Blade CLI 中新增子命令。**
- **发现"改了一个入口漏了另一个"时，回到领域概念统一贯通，不要逐入口打补丁。** #1467 就是因为逐入口补丁被整个关闭，由 #1468 从同一组领域概念重做。这和 `coverage-scan` 是一体两面：扫出遗漏之后，正确反应是收敛概念而不是补第 N 个入口。
- **聊天界面的能力先进 SDK，内置 Web 消费它，不要各写一份。** 当前聊天运行时由 `agent-client` 的 `AgentSession`/`SessionHub` 拥有，聊天面板、消息列表和富输入由 `agent-react` 共享；内置 Web 的 `apps/web/src/agent/chat-host/` 负责产品状态和环境注入，扩展侧栏直接消费 SDK。已完成迁移的证据见 [前端重构收尾](docs/specs/260924-frontend-refactor/summary.md)。剩余 Web 专属卡片、宿主适配和少量 helper 不等于两套完整聊天 UI。#1597 的教训仍适用：
  - **判定逻辑不许各写一份。**“什么状态下该显示成什么”优先共享；确需暂留副本时两处同名同签名并互相注释指明，样式和宿主扩展按边界注入。
  - **改共享聊天行为时必须查内置 Web、扩展和嵌入式 SDK 的消费链。** 共享组件不代表各宿主参数、生命周期和主题接线自动正确。
  - **新增的共享能力先做进 SDK 再让内置 Web 用**，不要在 `apps/web` 实现完再考虑要不要同步——#1361 的兜底就是这么漏掉的。
  - 用兜底盖住上游算错的数据，等于把 bug 藏到没有兜底的那一侧。要么修上游，要么所有受影响消费者一起兜。
- **Skill 和提示词内部不得自相矛盾。** #1401 的根因就是 `project-management` Skill 一边要求"不用 Session ID 命名"、一边要求"优先原地登记当前 Workspace"，而默认 Workspace 恰好以 Session ID 结尾——两条指令直接冲突，智能体必然选错。项目名和目录名要用业务名称，禁止 Session ID、UUID 等内部标识。
- **薄 Role Prompt + 职责互斥的 Skill。** Role Prompt 只留身份、Skill 路由和运行环境，业务方法只存在于对应 Skill 里。不新增 CLI 命令组、启动端点或服务端业务状态机来保证流程（#1383）。
- **Skill 只写粗粒度流程、用户偏好和踩过的坑，不写细节。** 细节有三重代价：越细越难维护；后来的人只会在上面继续堆，堆到没人敢删；而模型能力还在涨，写死的步骤反而挡住它本来能做对的泛化。判据是"模型不知道、或者知道也猜不到"——用户希望按什么顺序做事，以及真实发生过的失败。**易错点等真踩到了再写。** 事先替模型想好的易错点，人能想到说明模型多半也知道，写上去只是凑字数。同理，模型自己就会写的命令、通用技术常识、能从上下文推出来的判断，都不要写进 Skill。
- **不要让非技术用户回答技术问题。** #1425 下线 Git 工作区选择的首要理由就是"每次新建对话都要先答一道 Git 题"。同时不要在 UI 上承诺已经不存在的能力。

## 尖锐边界

这些是踩过的坑。共同点是：**违反之后不会报错，只会安静地不工作。**

- **不区分用户的共享路径，只能由一个 worker 准备**。单容器跑多个 uvicorn 时每个进程都会走完启动链路，凡是按 workspace 而非 user/session 分目录的资源（共享缓存与挂载），多进程同时"删了重建"会互相删掉对方正在写的内容——过去的 `.builtin-skills/` 全局发布因此让 worker 崩在 `FileNotFoundError`、绑不上端口，entrypoint 判定启动失败后循环重启，**nginx 永远等不到所以整个容器不服务**，而日志里只有一条看似无关的文件错误。约定与实现见 `host/src/blade_agent/host/worker_roles.py`：**单点准备归主 worker（HTTP worker 0），其余 worker 用 `prepare_once()` 等它发布的 ready 标记**，等待有超时兜底（超时宁可自己准备也不卡住）。相反，按 `user_id` / `session_id` 分目录的路径天然隔离，不需要协调。

  **这条同样适用于不区分用户的共享表，"是数据库"不等于安全。** 启动期回填/迁移如果对同一批行并发写，PostgreSQL 会行级互锁直接死锁（实测 `agent_board_project` 的 `workspace_key` 回填，5 个 worker 21 次 `DeadlockDetected`、容器重启 4 次）。SQLite 掩盖了这一点——它的写是全局串行的，所以**这类缺陷只在 PG 上炸，SQLite 环境怎么测都测不出来**，而生产是 PG。判据不是"路径还是表"，是"这个资源区分用户吗"；不区分就走 `prepare_once()`。

  写回填时还要让它真的只填缺口：值没变就不要 UPDATE。全量重写在单 worker 下只是浪费，多 worker 下就是死锁的来源。

  **`threading.Lock` 在多 worker 下不再是单点保证。** 每个进程各持一把，跨进程等于没有。既有代码里用 `self._lock` 保护共享写的地方，多 worker 之后语义都变了，不能想当然沿用。
- **内置 SKILL.md 必须控制在 Read 的 20000 字符阈值内**。按 **Unicode 字符数**计（一个汉字和一个字母都算 1），比较的是**加了行号前缀之后**的输出（`%6d\t`，每行多 7 字符，行间另有换行，完整返回还包含 checksum 后缀）。当前 Go 实现见 `ba/internal/runner/tools/text.go` / `text_read.go`；Python 对照见 `host/src/blade_agent/host/tool_host/file_ops.py` / `_file_read_guidance.py`。超标时智能体拿不到完整正文，只会收到“文件较大请用 rg 查询”。入口保留路由、粗流程、安全边界和真实踩坑，细节移入同包 `references/` 并明确按需入口；提交前按真实编号格式计算并留余量，不沿用历史长度数字。
- **`GET /api/version` 不能动，也不能挪到鉴权后面**。`connect-blade-agent-frontend` 技能要求智能体先读它的 `version`，再按这个号装 `@blade-hq/agent-client` 并在 `package.json` 里钉死（NPM 的 `latest` 常落后于 Server）。改字段名、下线接口或加上鉴权，智能体都不会报错，只会装错版本，等接入方跑起来才暴露。它在鉴权白名单里，保持公开可读。
- **流式与历史必须产生相同结果**。WebSocket 流式输出与 REST 历史加载要产出相同的事件序列和渲染结果，唯一例外是流式时 LLM token 逐字到达、历史加载时合并为完整消息。新增任何前端事件路径，两个通道都要验证。这是本仓库返工最多的一类缺陷。
- **调 blade-agent 后端 API 必须走 `BladeClient`**（`@blade-hq/agent-client`），它会带 bearer token。`apps/web` 里用 `@/agent` 导出的 `apiFetch` / `apiFetchText` / `apiFetchResponse`——它们只是 `BladeClient` 的薄封装，带 token 的是 `BladeClient` 而不是这层封装。原生 `fetch` 只靠浏览器 cookie，token 用户和 cookie 用户不一致时后端会按错误的 user_id 处理，返回 403/404，线上曾因此导致项目创建、导出、删除接连失败。例外只有两类：`packages/agent-client` 自身（它就是那个客户端的实现），以及非 blade-agent 的外部请求（如 `probePort`）。
- **悬停才出现的行内操作按钮不能占布局宽度**。`opacity-0` 的按钮照样撑开盒子，把同一行的名字挤成截断，而那块空间在不悬停时永远是空的——软件工厂侧栏的项目名就这么被吃掉了小半行，看上去只是"名字有点长"，不会有任何报错。行容器用 `web/apps/web/src/app.css` 里的 `.hover-row`，操作条用 `HoverRowActions` 组件（渲染 `.hover-row-actions`）：操作条绝对定位浮在行右端，下面垫一层同色渐变盖住文字；触屏设备没有悬停，组件会换成始终可见的「更多」按钮，不要直接手写 `hover-row-actions` 的 div。其它「`opacity-0 group-hover:opacity-100`」式的可交互按钮要同时加 `[@media(hover:none)]:opacity-100`，否则在触屏上（Tailwind 的 `hover:`/`group-hover:` 只在能悬停的设备生效）永远看不见；用 Tailwind 自带的任意变体而不是自定义变体，是因为 SDK 组件也会被接入方自己的 Tailwind 编译，自定义变体在那里不存在。纯装饰的悬停效果不用加。行背景不是侧栏底色时，在行容器上覆盖 `--hover-row-surface`。
- **沙盒和 BA 不一定在同一台机器上**。沙盒由 BSS 调度，正式部署时常在另一台机器（例如 preview 的 BA 在 218、沙盒在 249），开发和测试却常常同机，所以同机跑通不代表部署可用。沙盒内进程（商店插件 stdio、CLI、脚本）回连 BA 或其他服务时，不得使用 `127.0.0.1` / `localhost` / `host.docker.internal`，要按 `BLADE_PUBLIC_API_URL` → `endpoints.json` 的服务地址 → 本机回环的顺序选择（见 `server/deps.py` 的 `compose_blade_cli_env`）；BA 访问沙盒时也不要假设本地路径或本机端口可达。#4243 就是插件文件授权用了回环地址，同机正常、跨机时沙盒里连接被拒。涉及这类连通的改动要在跨机环境里进真实沙盒验证，没验证就在 PR 里写明。
- **正式产品运行路径不得强依赖外部 CDN 或互联网资源**，以保证离线断网计划部署仍可用。字体放 `web/apps/web/public/fonts/`，Tailwind 用本地 `web/apps/web/public/tailwindcss.js`。联网部署可以接入外部服务（例如用户行为埋点），但必须可配置启停、失败可降级，不能阻塞核心功能；新增任何 HTML/CSS 外部 URL 前仍先确认有本地替代。例外：纯研发内部查看的中间 HTML（调研报告、方案草稿），不进产品运行路径的可以用 CDN。
- **`host/src/blade_agent/host/tool_host/` 下禁止直接 IO 和进程调用**：不要 `import subprocess`、内建 `open()`、`Path.read_*/write_*`、`asyncio.create_subprocess_*`。路径解析用 `host/src/blade_agent/host/paths.py` 的 `resolve_tool_path()`，文件读写用 `ctx.runtime.file_system`，命令执行用 `ctx.runtime.command_runner`。注意这是**分层约束不是路径白名单**——智能体的运行时路径限制已在 #1446 取消，它可以访问进程权限范围内的任意绝对路径。`_document_readers.py` 因调用 LibreOffice/antiword 是临时例外。
- **「调试日志」（`/debug/:sessionId`）是内部工具**，相关 REST client 和 schema 必须留在 `web/apps/web/src/` 内，禁止进 `web/packages/` 下的 SDK 包（`agent-client` / `agent-react`），否则会泄露给第三方接入方。后端 endpoint 也不对外宣传。
- **`/plan-dev` 和 `/chat-dev` 是独立开发调试页，不要删**。它们看起来像废弃页面，实际是迭代和 debug 用的。
- **旧会话模板已退役**，禁止再往注册表加条目。新顶层包一律用 Solution 形态实现（见 `host/src/blade_agent/host/solutions/` 与 `docs/specs/260506-solution-architecture/`）。
- **LLM 工具参数里的长度限制写"词数"不写"字数"**。模型通过 tokenizer 理解文本，没有字数概念。写"5 词以内"，不写"10 字以内"。
- **术语**：`rewind` 是历史回溯/检查点恢复，`replay` 是按历史会话回放，两者不是一个功能。
- **正式镜像会把 Python 源码编译成原生扩展**。`core/src`、`host/src`、`server/src` 的常规模块都会编译；依赖源码路径、AST 或子进程复制的文件由 `scripts/build_native_extensions.py` 显式保留——不要在这些保留文件里放核心算法或密钥。

## 开发命令

只列不显然的部分。常规命令（`uv sync`、`pnpm dev`、`ruff check`、`pnpm lint`）按标准用法即可，工具配置查配置文件。

```bash
# 本地后端必须通过启动脚本：它会在 8020 运行 Go 网关，并把尚未迁移的
# 路由转发到 18020 的 uvicorn。直接在 8020 起 uvicorn 会绕过已切流接口。
# 脚本禁止 --reload：后端会写 workspace/ 会话文件，reload 会断开 WebSocket
./start_server.sh

# 清理 8020 端口：先看清进程再精确杀
#   `lsof -ti tcp:8020 | xargs kill` 会杀掉前端 dev server
#   `kill $(lsof -nP -tiTCP:8020 -sTCP:LISTEN)` 会杀掉 OrbStack 端口转发进程，导致 Docker 引擎挂掉
lsof -nP -iTCP:8020 -sTCP:LISTEN   # 确认进程名和 PID，只杀 uvicorn/python

# Python 全量回归（这个用例写仓库根目录，必须单独串行）
uv run pytest -q -n 4 --dist loadfile --timeout=30 --durations=20 \
  --deselect tests/test_server_frontend.py::test_create_app_resolves_default_paths_from_repo_root
uv run pytest -q -n 0 --timeout=30 \
  tests/test_server_frontend.py::test_create_app_resolves_default_paths_from_repo_root
```

用户安装的 Skill 来自 Hub，内置 Skill 使用独立 builtin 链路；会话级技能快照与正常 Hub 更新保留。`BLADE_SKILL_PATHS` 已退役：解析后非空会在启动时报错，空或未设置不阻断启动；不得恢复本地技能源扫描、旧挂载或 resync。

### Python 测试并行约定

CI 目标是每个分片不超过 30 秒，用 6 个基于 `.test_durations` 的耗时均衡分片，每片固定 `-n 4 --dist loadfile`。不要改成全局 pytest `addopts`，也不要换成 `load` / `worksteal` / `loadscope`。

- 新增测试必须可重复、默认离线、适合 `loadfile` 并行：不依赖执行顺序、其他 worker 的进程内全局状态、仓库根目录的可变文件或固定端口；文件和数据库放 `tmp_path`。
- 单元测试禁止用长 `sleep` 等状态变化，改用零延迟注入、fake clock、事件或有上限的条件轮询。
- marker 划分：真实网络/服务用 `e2e`，真实 Docker/沙盒用 `docker` 或 `requires_docker`，依赖宿主 subprocess/信号/后台进程语义的用 `process`。不要用 marker 掩盖本可修复的慢测试或竞态。
- 必须串行的例外用例要显式排除并补跑，同时在 `local_check.sh` 和 CI 同步维护，并写明为什么不能用 `tmp_path`。
- 大参数化用例要给短而稳定的 `ids`，不要把大 payload、二进制或随机值展开进 node ID——会撑爆 `.test_durations` 让分片失效。
- 增删改慢测试或分片失衡时，在干净环境串行刷新基线，**不要手工编辑 `.test_durations`**：

```bash
uv run pytest -q -n 0 --store-durations --clean-durations
uv run python scripts/compact_test_durations.py --check
uv run python scripts/check_test_shards.py
```

改测试基础设施、全局 fixture、marker 选择或分片配置时，要证明 6 个分片的并集与默认 collection 一致且无重复，并单独验证被排除的串行用例。`local_check.sh` 和 CI 里的 collection/baseline 校验不得删除。

## 用容器挂载源码调试

把源码 bind mount 进已部署的容器来调试（而不是跑本地 dev server）时，有三件事和直觉不符——「改完重启没变化」基本都是踩了这几条：

- **前端改完必须先 `cd web && pnpm build` 再重启容器。** 容器只服务 `web/apps/web/dist` 构建产物，挂载源码不会触发构建。这是最常见的原因。
- **`builtin/clis/blade-cli/` 改完必须为容器的 Linux 架构重新构建 `builtin/clis/blade-cli/dist/blade`，并把这个 `dist` 一起挂载，然后重建容器。** 只挂载 `core/host/server/web` 不会更新镜像里的 CLI；只重启或重建沙盒仍会注入旧二进制。
- **后端 Python 挂载后直接跑源码 `.py`**，覆盖正式镜像里编译好的 `.so`，所以以本地源码为准；重启容器即可生效。

重跑部署脚本发版会替换掉调试挂载，需要重新应用。具体的 compose 文件、脚本名和路径取决于那台机器怎么部署的，看部署目录里的 `docker-compose.dev.yaml` 和配套脚本。

## 提交前验证与 CI 分工

- **本地验证为主，云端保持轻检查。** 这是降低 GitHub Actions 和 Blacksmith 运行费用的明确取舍；AI 编码智能体也承担提交前的本地验证，不把普通 PR 未跑完整云端回归视为检查缺失。
- **开发者对最终提交的验证负责。** 提交前按受影响模块执行编译和相关测试，在 PR 正文记录验证对应的 commit（未提交时记录基线及改动范围）、实际命令、结果和未覆盖项。测试后又修改相关逻辑时补跑受影响部分；仅提交文档时检查内容与引用，不加无关测试。普通改动不要求本地或 PR CI 全量回归，`local_check.sh` 保留为需要完整检查时的入口。
- Go CLI 改动要编译受影响的交付目标。`ba/` 服务端交付目标为 Linux，Windows 桌面使用独立的 `blade-cli`。Windows 专属进程、文件锁、安装和覆盖更新行为必须有 Windows 实机或手动 workflow 证据，交叉编译通过不能代替平台行为验证。聊天行为要覆盖 SDK 消费方及流式/历史两条路径，数据库改动要验证生产使用的 PostgreSQL。
- PR CI 做补丁检查、Python/Web lint、Python 路由导出一致性和 RequiredRevision/Alembic head 一致性检查，纯文档改动按工作流跳过无关步骤。Python 六分片、PG、跨语言/SDK 契约、原生扩展、应用构建、Windows/Android 交付及运行时模型检查集中在每日 main 回归或手动 workflow 执行。PR 轻检查通过不代表这些完整验证已执行；发版前检查待发布提交对应的回归与交付验证结果，未验证或失败时不得宣称验收完成。
- 每日回归失败由对应改动的开发者及时排查，复现到引入问题的提交后修复或回退；不能因 PR 轻量检查通过而忽略每日失败。

## Git 与 PR

- **禁止直接推 main**，一律走 PR。
- **改动完成并验证通过（相关 lint/测试跑过）后，自行走完 commit → push 分支 → `gh pr create` → babysit 这一整条链，不用等用户开口。** 提交前确认不在 main 分支。`git add` / `git commit` 保持小而聚焦，一个阶段性改动一次提交。不确定该不该入库时（实验性代码、用户手改过的文件）先问。
- **PR 开出来之后用 `.claude/skills/babysit-pr/SKILL.md` 跟到底**：盯 review 和 CI，判断反馈该不该修，逐条回复。
- **线上 Codex 自动 code review 的意见按它自己的分级来：`[P1]` 必修，`[P2]` 选修。** 这轮 review 最大的噪音是引导过度设计：把静态竞争、极端 corner case 写成必修项，围绕它加状态机、状态位、长期并存的分支。看到这类意见先问一句"这个时序在真实使用里会发生吗"——"用户在 0.5 秒内连点多个按钮"这种场景正常用户不会触发，不值得为它把维护成本永久留在代码里。**确实要处理时用引导解决，不要用状态机解决**：连点就给按钮加 loading 态告诉用户"正在处理"，他点不到第二次就够了。`[P2]` 可以不改，但必须在 PR 里回复说明为什么；不要因为意见连续多轮、措辞像必修，就一路升级实现复杂度。
- **Codex review 意见数（不含作者自己的回复）超过 20 条，不再逐条打补丁，先停下来重新审视架构、必要时重写这部分改动。** 意见数这么多通常说明问题出在设计层面，逐条按评论修只是在一个不合适的架构上不断打补丁，改的越多、结构越乱，用不了多久就会垮掉；这时候该做的是回到设计本身重新想一遍，而不是继续对着 20+ 条意见一条条改。
- **`rebase`、`reset --hard`、打 tag、release、部署仍需用户明确指示**；merge 不再默认需要确认。
- **所有 PR 用 squash merge**：`gh pr merge <PR编号> --squash`。是否自主合并按 `.claude/skills/babysit-pr/SKILL.md` 的门槛判断；用户明确要求保持 OPEN、不要合并或只观察时除外。
- **所有 GitHub 操作走本地 `gh` CLI**，不要用 Codex 内置的 GitHub 工具或连接器——多人可能共用同一个 Codex 账号，内置工具可能以错误的 GitHub 身份执行。直接执行命令即可，不要预先检查 `gh` 是否安装或登录，等它真的失败了再处理。
- **PR 描述里写明"本 PR 不做什么"**。未修复 review 意见的第一大原因（24.8%）是"真问题但超出本 PR 范围"，提前划清范围能省掉一轮拉扯。
- **创建 PR 前必须先检查相关 GitHub issue**：除确实没有产品 issue 的纯文档、依赖升级、CI/构建和内部工具维护外，优先复用已有 issue；找不到合适的 issue 时先创建，再提交 PR。PR body 必须明确列出本次工作的 issue 关联：完整解决的 issue 使用 GitHub closing keyword（`Closes #N`、`Fixes #N` 或 `Resolves #N`），相关但未完全解决的 issue 使用 `Related to #N`（或等价的非关闭表述），不能只放普通链接。
- **一个 PR 对应多个 issue 时逐条列出并区分语义**。不要为了自动关闭而关闭尚未完成的 issue；需要拆分进度时，以主 issue / BIG issue 追踪整体目标，在 PR 中用 `Related to #N` 关联主 issue，并用 closing keyword 只关闭本 PR 实际完成的子 issue，同时说明剩余工作。
- **PR 创建后发现遗漏的 issue 关联必须及时补充**，直接编辑 PR body，保持关联信息与实际改动一致。
- **PR 应按独立、完整、可验证的用户价值切片组织，不按架构层机械拆分。** 通常不超过 8 个文件、净改动不超过 300 行、单模块、单一行为的局部修复可以不新增正式 spec；9–20 个文件、300–1000 行或跨两个架构层至少写短设计；超过 20 个文件、1000 行以上或跨三个以上架构层默认写正式 spec。涉及数据库/迁移、公共 API、Socket 协议、SDK 行为、权限、安全、历史/流式/回放、生命周期、并发取消、跨实例、部署切流或数据兼容时，无论规模都必须写设计说明。
- 提交信息和 PR 标题、描述都用**中文**，前缀用英文：`build` / `chore` / `ci` / `docs` / `feat` / `fix` / `perf` / `refactor` / `revert` / `style` / `test`，可带 scope，首字母小写。例：`fix(executor): 修复 agent loop 中的内存泄漏`。每个 PR 都必须有完整描述；**禁止**写 "Generated with Claude Code" 或 "Co-Authored-By: Claude"。
- 分支名用类型前缀 + `/` 层级：`feat/...`、`fix/...`、`refactor/...`。
- PR 描述用 `gh pr create/edit --body-file` 或 heredoc，不要用 `--body "...\n..."`（换行转义会出问题）。除纯文档、依赖升级、CI/构建和内部工具维护等确实没有产品 issue 的维护 PR 外，都必须按上述规则关联 issue；例外时在 body 说明原因。
- 发现 bug 但不便立刻修，用 `gh issue create` 记录，不要忽略。

## 工作流

- **改 feature 前先读 `.claude/skills/coverage-scan/SKILL.md`**。本仓库最高频的缺陷类型是"改了一个入口漏了另一个"。
- **写 spec（需求/设计/任务）时读 `.claude/skills/spec/SKILL.md`**。
- **设计开发方案、创建或重整 GitHub issue / sub-issue 时读 `.claude/skills/design-issues/SKILL.md`**。按本期整体交付组织 PR，子任务默认各一个实现 commit；正文须包含代码设计与可核验的验收证据要求。
- **BA 与 PA 独立版本、独立发布**：BA 用 `vYYMM.M.N`，PA 用 `pa-vYYMM.M.N`（均可带 `-beta.N` / `-rc.N`），版本序号各自递增，不能要求两者同版。PA Release 只出 `personal-agent` 镜像，不发布 BA/runner、npm/PyPI SDK 或沙盒；镜像内 SDK 从 PA 同一 source SHA 构建，不等于 BA 服务版本。两个前缀的 tag 都通过 GitHub Release 创建，具体流程读 release Skill。
- **一切发版相关操作读 `.claude/skills/release/SKILL.md`**——用户提到发版、alpha/beta、正式版、hotfix、版本号、打 tag、GitHub Release 时都算。它是分支与发版规则的唯一完整来源。两条硬规则先记住：功能只进 main；正式版、RC 和 LTS fix 发版前必须让用户明确确认完整 tag；beta 发布默认按 release Skill 的真实序号递增规则直接执行，无需用户二次确认。


## Blade Agent 研发者与产品用户

“不要让非技术用户回答技术问题”只适用于 Blade Agent 面向终端用户的产品交互；本仓库开发者和 coding agent 是技术用户，可以直接讨论代码、架构、测试、Git、PR 和部署。

