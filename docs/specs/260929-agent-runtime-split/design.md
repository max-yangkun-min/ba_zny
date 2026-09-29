# 技术设计：智能体运行时独立化

需求见 [requirements.md](requirements.md)，任务拆分见 [tasks.md](tasks.md)，调研结论见 #3143。设计基线 commit：`abafe16ae`。

## 1. 架构概览

```mermaid
flowchart LR
  Browser[浏览器 / SDK] -->|HTTP + Socket.IO| Server
  subgraph ServerC[server 容器，经常升级]
    Server[nginx + Go ba + 尚未迁移的 Python 路由<br/>（不含智能体循环）]
  end
  subgraph RunnerC[runner 容器，很少升级]
    Runner[Go runner<br/>每个会话一个 goroutine]
  end
  Redis[(Redis)]
  Log[(共享卷：事件日志<br/>workspace/&lt;sid&gt;/.blade/history)]
  Server -- 命令 --> Redis
  Redis -- 事件 --> Server
  Runner -- 事件 / 租约 --> Redis
  Redis -- 命令 --> Runner
  Runner -- 查询：上下文、平台工具、凭据 --> Server
  Runner -- 唯一写入（持有文件锁） --> Log
  Server -- 只读 --> Log
  Runner -- 直连 --> LLM[LLM 网关]
  Runner -- 直连，令牌 + 世代号 --> Daemon[沙盒内 blade daemon]
  Server -- 生命周期：创建、休眠、回收 --> Sandbox[用户沙盒容器]
  Daemon --- Sandbox
```

核心原则：**runner 只放机制，经常变的内容和业务都留在 server**。近两个月 main 共 1277 次提交，其中狭义循环 `core/runtime` 只有 19 次，而 engine、编排、沙盒、会话等 host 层合计四五百次。切分线划错，runner 就会跟着 server 频繁升级，拆分失去意义。

本期部署约束：**每台机器同一时刻只有一个处于服务状态的 runner 进程**；只有在 runner 升级的排空期间，新旧两个进程短暂并存。多个 runner 同时服务属于多机阶段，不在本期范围。下文的单一写入方案依赖这条约束。

## 2. 切分线

| 放进 runner（机制，很少变） | 留在 server（内容与业务，经常变） |
|---|---|
| 核心循环：LLM 调用、响应解析、工具分发、暂停与终止 | 系统提示词、Skill、Solution、Role 的内容 |
| LLM 流式客户端（连接池、重试、会话亲和头） | 模型目录与配置、用户凭据 |
| 上下文组装与投影机制（现 `prompting/assembler.py`、`context_projector.py`、`open_step.py`） | 各 Context 原子的数据来源（现 `ContextServices` 的 fetcher） |
| 压缩机制（token 预算、摘要调用、归档） | 平台工具：ReadSkill、CD、WebSearch、WebFetch 等；看板、发布等 blade CLI 回调的 REST 接口 |
| hook 执行机制（匹配、预算、合并语义） | hook 集合（资源仓安装的 hook 包） |
| 事件日志写入、序号、世代号 | 投影、历史接口、Socket.IO 推送、搜索索引 |
| 沙盒命令执行通道（直连 daemon） | 沙盒生命周期：创建、端口、home 卷、休眠、回收 |
| 子智能体（fork）的运行 | 会话元数据、状态表、消息队列、容量控制 |

说明：

- 现有 `prompting/types.py` 的 `ContextServices`（由 `orchestrator/chat.py:428-594` 填充）已经是一道现成的缝：每个字段都是异步 fetcher。runner 侧把它们实现为「向 server 查询」即可，投影决策（依赖日志里之前的 context 记录）留在 runner。
- 看板、发布、知识库、记忆、房间、浏览器、远程电脑等平台能力，今天就是沙盒里的 blade CLI 回调 server REST，天然已在 server 侧。runner 只需把 `BLADE_API_URL/TOKEN/SESSION_ID` 注入命令环境。
- 上下文投影和压缩机制放在 runner，意味着修改它们需要升级 runner。这两块近两个月改动不多，且与事件日志强相关，放在 runner 可以避免每个 step 多次跨服务调用；接受这一代价。
- **runner 直接访问文件的范围**：模型发起的文件读写（Read/Write/Edit 等工具）一律经沙盒或用户电脑上的 daemon 执行，runner 自己不按模型给出的路径读写文件。runner 直接访问的只有平台自身需要的文件：会话事件日志、PLAN.yaml、图片附件、skill_data 快照、压缩归档（现 `orchestrator/chat.py:234,949,1196,1229,1395`）。这些路径由 runner 按会话 ID 计算，统一经固定根目录的路径解析（Go 侧复用 `ba/internal/host/workspace`，拒绝符号链接越界），不接受外部传入的任意路径。

## 3. Redis 的用法

Redis 只做传输、路由和短期缓冲，**不是任何数据的唯一存储**：持久事件以事件日志为准，会话状态以 server 数据库为准，写入互斥以文件锁为准（第 5 节）。Redis 开启 AOF 持久化（每秒刷盘）。

| 用途 | 结构 | 投递与确认 |
|---|---|---|
| 待领取的 run | Stream `runs:pending`，消费组 `runners` | 至少投递一次：runner 用 `XREADGROUP` 领取，取得会话文件锁并写入 `run_start` 后才 `XACK`；崩溃未确认的消息由存活 runner 用 `XAUTOCLAIM` 接管。按 `run_id` 去重：日志里已有该 `run_start` 则直接确认 |
| 会话命令 | Stream `sess:{sid}:cmd` | 持有会话的 runner 读取；命令写入事件日志（或已执行）后才确认；按命令 ID 去重。无人持有时命令留在 Stream 中，由下一个持有者处理 |
| 会话事件 | Stream `sess:{sid}:evt`，按长度裁剪 | **可丢弃的实时缓存**。持久事件一律以日志 `seq` 为准，裁剪或丢失后 server 从日志补 |
| 会话租约 | String `sess:{sid}:lease` = `{runner_id, gen}`，带过期 | 获取、续期、释放都用 Lua 脚本做「比较后设置」；只用于路由和判断「谁在处理」，写入互斥由文件锁保证 |
| 世代号 | String `sess:{sid}:gen`，`INCR` | Redis 数据丢失时取 `max(Redis 值, 日志最后一条记录的 gen) + 1` |
| runner 注册表 | Key `runner:{id}`，带过期，定期心跳 | 心跳消失即判定实例失效 |
| runner 持有的会话 | Set `runner:{id}:sessions` | 取得会话时加入、释放时移除；新进程启动时扫描已失效实例的集合，逐个接手 |
| 恢复失败计数 | String `sess:{sid}:recover_fail` | 连续自动恢复失败次数，一次成功的 step 后清零 |

**Redis 不可用时**：runner 不再开始新的 step，当前 step 照常完成并写入日志（文件锁仍由它持有），然后等待 Redis 恢复；恢复后按日志和 `runner:{id}:sessions` 重建租约。server 期间的实时推送中断，恢复后按日志 `seq` 补发。

## 4. 事件日志

沿用现有 `session.jsonl`（`host/sessions/history.py`），Go 侧已有读取、分支与投影（`ba/internal/host/sessions/history.go`、`ba/internal/host/projections/builder.go`），但它们不理解下面新增的字段和记录，需要随本期一起扩展。格式**只增不改**：

1. **序号与世代号**：每条记录新增 `seq` 和 `gen`。`seq` 在会话内全局单调递增，覆盖所有记录类型（消息、context、注解、控制记录），也覆盖所有 loop：子智能体的记录与根循环写在同一个 `session.jsonl`（现状即如此，以 `loop_name` 区分）。旧版 `subagents/*.jsonl` 只读不写。
2. **运行控制记录**：
   - `run_start`：本次 run 冻结的 RunSpec（第 6 节，不含密钥和可调用对象），接手的 runner 按它继续，不重新向 server 取。
   - `step_start` / `step_end`：配对边界；`step_end` 记录 step_index、turn_limit、turn_id、branch_tip。
   - `tool_started`：工具调用 ID，工具执行前写入；现有 tool 消息即「工具结束」。
   - `loop_started` / `loop_ended`：子智能体的完整描述（冻结的 system prompt 或其输入、工具子集、LLM 配置、剩余轮数、父历史 branch_tip），取代只在内存的 `_fork_pause_registry`，使子智能体的暂停与崩溃后续跑都能跨进程进行。
   - `run_end`：保证每 run 一次的收尾动作只执行一次。
3. **单一写入方**：会话由某个 runner 持有期间，只有它能写该会话的日志（互斥方式见第 5 节）。server 侧现有的每个写入点都改为命令或迁出运行时路径；清单是任务 4 的交付物，已知的包括：模式切换与 rewind（`engine.py`）、`ask_user_answer`（`engine.py:987-997`、`fork_resume.py`）、turn_timing 注解（`bridge.py:311-323`）、回收提示（`session_guards.py:98-103`）、run_timing、console_selection、what-if 与 replay、测试会话重建、导入。
4. **native 会话单独处理**：native 会话（Codex 等）不进入 runner，它的历史仍由 server 的 native 路径写入（`socketio_daemon.py:545-604`）。native 会话没有 runner 持有，不存在两个写入方；它写入的记录同样带 `seq`，由 server 用同一把文件锁分配。
5. **需要改写整个文件的操作**：技能编辑器的线性 rewind（`engine.py:1181`，`truncate_to` 物理删除后续记录）保持现有语义，改为发给持有者的命令，由持有文件锁的 runner 执行；导入只允许作用于无人持有的会话。
6. **读取不写入**：去掉 Python `load()`（`history.py:195-203`）与 Go `MigrateImages`（`history_handlers.go:353-365`）在读取路径上的改写。背景：#2901 起图片外置为 `.blade/history/media/` 下的文件，旧会话中的内联 base64 图片靠「首次打开时迁移」处理。切换前这一机制保持不变；切换部署的停机窗口内（所有任务已停止、没有写入方）执行一次性离线迁移命令处理全部旧会话，之后图片外置只在写入时做，读取路径不再需要写文件。验收：并发读取历史不改变文件的内容和修改时间。
7. **写入顺序**：先追加日志（持有文件锁），成功后再发布到 Redis 事件流。日志写入失败则该事件不发布、step 失败。
8. **残缺行**：进程在写一行的中途退出会留下残缺的最后一行。新持有者取得文件锁后先截掉残缺尾行，再继续写入；读方跳过残缺行。
9. **临时增量不落盘**：token 增量、`tool:result:delta` 只进 Redis 事件流，带上所属 step 的序号；允许丢失，历史加载时由完整记录替代，不影响最终投影。这是「流式与历史一致」唯一允许的差异。

## 5. 会话归属与写入互斥

- **文件锁是写入互斥的依据**：runner 持有会话期间，对该会话的日志文件持有排他文件锁（flock）。进程退出时操作系统自动释放锁，所以崩溃的进程不会留下「还在写的旧写入方」。取得锁之前不得写入。
- **锁出问题只影响单个会话，不影响整个 runner**：
  - 每个会话一把锁，没有全局锁；每个会话只持有自己那一把，不存在锁顺序死锁。
  - 加锁只用非阻塞方式（`LOCK_EX | LOCK_NB`），拿不到就视为「会话在别人手里」，稍后重试并记录指标，线程不会卡在等锁上。
  - 读取历史不加锁，锁的问题不影响查看会话。
  - 兜底：提供「等锁超过若干分钟的会话数」指标与告警；接手时持续拿不到锁超过时限，将该会话置为 INTERRUPTED 并提示用户可点「继续」；重启 runner 会释放全部锁，是安全的恢复手段。
  - 使用限制：文件锁只在同一个 Linux 内核内可靠。会写日志的进程（runner，以及写 native 会话日志的 server）必须运行在同一台机器上并挂载本地卷；macOS 开发环境中不能一个在容器里、一个在宿主机上。
- **Redis 租约负责路由**：告诉 server 和其他 runner「这个会话现在由谁处理」。租约与文件锁同时取得、同时释放；二者不一致时（例如 Redis 数据丢失）以文件锁为准。
- **世代号**：每次取得会话时加一，写进每条日志记录，也传给沙盒 daemon。它的作用是标记和排查，以及让 daemon 拒绝旧世代的命令调用；不承担写入互斥。
- **失去租约**：runner 续期失败时，停止该会话的新 step，完成当前写入后释放文件锁。
- 现有 `session_activity_lease`（`sessions/activity_lease.py`）的每用户并发上限语义保留在 server 的容量控制里。
- 同一会话同时只能有一个 run（与现有 `orchestrator/chat.py:772-774` 一致）。
- 多机阶段文件锁不再适用，届时另行设计；本期不为它预留抽象。

## 6. runner 与 server 的协议

完整候选清单与代码位置见调研记录（#3143）。归纳如下：

**命令（server → runner，经 Redis）**

| 命令 | 要点 |
|---|---|
| StartRun | 覆盖所有启动入口（清单见任务 12）；携带 `run_id` |
| StopRun | 用户主动停止，语义同现在的取消（这是用户的明确操作，不受配对原则约束；被停止的工具以「已停止」作为结果完成配对） |
| AppendInput | 运行中插话、提问回答 |
| AppendRecord | server 需要写入历史的记录：模式切换、rewind、注解、回收提示等 |
| Truncate | 技能编辑器的线性 rewind |
| Compact | 手动压缩 |
| Drain | 排空指令（运维用） |

**查询（runner → server，内部 HTTP，带服务间鉴权）**

| 查询 | 要点 |
|---|---|
| GetRunSpec | run 开始时获取 RunSpec；结果写入 `run_start`，同一个 run 在交接后沿用，不重新获取 |
| RenderSystemSections | 每个 step 刷新系统提示词（现 `chat.py:1497-1533`）；server 不可用时沿用上一步的版本，不阻塞 |
| LoadContextAtoms | `ContextServices` 各项的远程版本：用户画像、环境变量、已连接电脑、插件 MCP、群组指令、记忆召回、技能推荐、知识库等 |
| CallPlatformTool | 执行留在 server 的工具；server 不可用时直接把错误作为工具结果返回，不等待 |
| ValidateSubmitResult | headless 结构化输出的校验（现 `ChatRequest.submit_result_validator` 是可调用对象，改为 server 侧校验接口） |
| ResolveToolEnv | 沙盒命令的环境变量（含 blade CLI 回调凭据）；run 开始时获取，整个 run 内缓存 |
| DaemonExec / DaemonAttach / DaemonFile | daemon 会话的命令执行、按调用 ID 接回输出、文件读写；由 server 转发给用户电脑上的 daemon |
| GetCredential | 网关模式下的用户 PAT；只存 runner 内存 |

**RunSpec**：以现有 `ChatRequest`（`orchestrator/chat_types.py:14-40`）和所有启动入口传入的参数为基线定义，逐字段标明属于三类之一：可序列化并冻结的数据（模型与思考覆盖、headless、output_schema、compaction_ratio、branch_tip、display_message、client_request_id、app_runtime_note、kb_note、room_note 等）；密钥（只以引用出现，runner 用 GetCredential 取）；可调用对象（改为 server 查询，如 ValidateSubmitResult）。RunSpec 总是由 server 按会话元数据生成，与今天构造 `ChatRequest` 的方式相同，所以切换前的历史会话不需要任何旧的 `run_start` 也能继续对话。

**平台工具不需要幂等机制**：留在 server 的工具（ReadSkill、CD、WebSearch、WebFetch 等）都是只读或「设置为某个值」的操作，重复执行结果相同，接手后直接重新执行。有外部副作用的平台操作（看板、发布、知识库写入等）都经沙盒里的 blade CLI 调用，由沙盒命令的按调用 ID 接回覆盖。今后新增的 server 侧工具必须保持只读或可重复执行，否则应经沙盒 CLI 提供。

**事件（runner → server，经 Redis 事件流）**：运行生命周期、流式增量、持久记录通知、压缩、状态迁移（由 server 写 sessions 表）、工具副作用、子智能体与暂停、计划进度、LLM 用量。server 负责投影、推送、写业务表、搜索索引。server 按 `(session_id, seq)` 幂等处理：同一事件处理两次，结果不变。

**runner 直连**：LLM 网关；沙盒内 blade daemon。daemon 会话的用户电脑无法直连，经 server 转发。

## 7. 配对边界交接与恢复

```mermaid
sequenceDiagram
  participant Old as 旧 runner（排空中）
  participant R as Redis
  participant L as 事件日志
  participant New as 新 runner
  Old->>R: 退出 runs:pending 消费组
  Note over Old: 等待在途工具（含子智能体）全部返回
  Old->>L: step_end（seq, gen=5）
  Old->>L: 释放文件锁
  Old->>R: 释放租约，写入 runs:pending（续跑）
  New->>R: 领取续跑，取得租约，INCR gen → 6
  New->>L: 取得文件锁，截掉残缺尾行，读取日志重建状态
  New->>L: step_start（gen=6）
  Note over New: 继续下一个 step
```

- **配对原则**：子智能体对父智能体来说就是一个工具。会话只在每个 tool_call 都有配对的 tool_result、且没有进行中的 LLM 响应时才接受外部变化，这与插话消息的注入时点一致（插话在整批工具执行完之后才注入，`core/runtime/loop.py:1671`；没有工具调用时在回复之后注入，`loop.py:1177`）。交接、续跑都遵守同一条。
- 交接一定是**协作式排空**，不能直接取消旧 runner 的任务：现有取消路径会触发计划进度收尾、多消费一次插话等副作用（`core/runtime/loop.py:1706-1715`）。排空不设强制中断的时间上限，旧 runner 等到配对边界再交出会话。
- 续跑复用现有原语：`start_reason="parent-continuation"`，不写用户消息，从日志重建 LLM 历史（`fork_resume.py:519-534`、`orchestrator/open_step.py:94-105`）。
- **崩溃后先推进到配对边界**（只有崩溃这种非计划情况，才会在配对边界之外接手）：
  1. LLM 输出未完成：丢弃，重新请求。LLM 响应完整之前不会写入 tool_call，所以这里没有待配对的工具。
  2. 在途工具（`tool_started` 无结束）不重新执行，而是取得真实结果：沙盒或 daemon 命令按调用 ID 接回并等待结束；留在 server 的平台工具重新执行（第 6 节）。
  3. 在途子智能体递归应用同一规则：按 `loop_started` 的描述和它已写入的记录，从它自己的最后一个配对边界续跑到结束，结果作为父智能体这次工具调用的 tool_result。续跑复用现有的 `parent-continuation` 原语。
  4. 只有结果确实无法取回时（例如沙盒已被销毁、输出丢失），才写入一条说明「执行被中断、结果无法取回」的错误结果完成配对。
- **取消**：LLM 请求、server 查询、daemon 调用都通过 context 取消；取消后迟到的输出按 step 标识丢弃，不写入日志。
- **卡住**不是交接：LLM 连续 15 分钟无输出时取消并重新请求；工具超过自身超时再加 1 分钟时，以超时错误作为该工具的结果完成配对（与现在工具超时的行为一致）。

## 8. 执行守护进程

沙盒里和用户电脑上运行的是同一个 `blade daemon` 程序（`builtin/clis/blade-cli/internal/daemon/`）。执行语义统一，连接方式分两种。两者的协议（方法、错误码、输出偏移、世代号）先写成协议文档，再实现。

**现状与变化**

| 场景 | 现状 | 本方案 |
|---|---|---|
| 沙盒会话 | 默认由 server 的 Python 进程直接调 Docker exec 执行，输出经这条 exec 连接流回；沙盒 daemon 是可选路径，默认关闭（`BLADE_SANDBOX_DAEMON_ENABLED`），开启时由 Python 连 daemon 的 unix socket | **改为一律走 daemon**：runner 主动连沙盒里的 daemon（daemon 监听 TCP），输出写入沙盒内文件。daemon 由 server 在创建或唤醒沙盒时拉起（server 有 Docker 权限） |
| daemon 会话（用户电脑） | 用户电脑上的 daemon 经 WebSocket 主动连 server，server 下发命令 | 连接方向不变；下命令的一方从 Python 循环改为 runner，经 server 转发 |

沙盒会话不再使用 Docker exec 的原因：exec 的输出流绑定在发起 exec 的进程上，进程退出后无法接回，满足不了无感升级与崩溃恢复；并且调用 Docker exec 需要挂载 Docker socket（等同宿主 root），runner 不应持有。daemon 过去默认关闭的已知问题（macOS 上 unix socket 不稳定、单连接串行）随改为 TCP 与多路复用一并解决。

**执行语义（两种连接共用）**

- 新增 `exec_start(call_id, …)`、`exec_attach(call_id, offset)`、`exec_status`、`exec_cancel`。今天执行状态只在进程内（`daemon.go:41-65`），改为把输出和结果写入按调用 ID 划分的文件（参照后台任务的 `combined.log + result.json`），daemon 自身重启也能接回。
- 同一个调用 ID 重复 start 时返回已有执行，不重复执行。
- 复用 daemon 已有的 `runtime_fence` generation 机制，旧世代的调用被拒绝。
- 传递输出上限，如实返回截断标志。
- 调用 ID 从工具层一路透传（今天 `tool_host/bash.py` 只把 `tool_call_id` 用于前端增量，执行层另生成 uuid）。
- 文件读写、终端会话等现有能力保留。

**沙盒里的 daemon：runner 直连**

- 由 unix socket（`daemon.go:222-266`）改为 TCP 监听、可多路复用（带请求 ID）。端口通过 Docker 发布到宿主，做法与 browserd / appmirrord 一致。
- 每个沙盒一个令牌：创建沙盒时由平台生成，经环境变量注入 daemon、交给 runner，不落盘；daemon 只接受带正确令牌的请求，防止其他用户的沙盒或宿主机上的其他程序在该沙盒里执行命令。同一用户的多个会话共享一个持久容器，属于同一用户，不再按会话区分令牌。带 `boot_id` 检测 daemon 重启。
- 世代号用于正确性而非安全：daemon 记住每个会话最新的世代号，拒绝更旧的请求，使交接后旧 runner 迟到的命令不生效。
- server 升级不影响正在执行的命令，因为命令流不再经过 server 进程的 docker exec 连接。

**用户电脑上的 daemon（daemon 会话）：经 server 转发**

- 走现有 `/ws/daemon` 连接。runner 通过 server 的内部接口 `DaemonExec` / `DaemonAttach` / `DaemonFile` 发起调用，server 只转发，不保存执行状态。
- server 升级时，用户电脑上的命令继续执行；daemon 重新连上新的 server 后，runner 按调用 ID 取回输出。server 升级的时机不受 runner 控制，可能正好落在某个命令「已下发、结果未返回」的时候；按配对原则，runner 不用一个并不真实的错误结果凑配对（命令其实还在用户电脑上执行，智能体看到失败可能重跑），而是等 daemon 重连后按调用 ID 取回真实结果。这与崩溃恢复用的是同一个能力。升级期间新发起的调用则直接得到错误结果。
- 用户电脑离线时，行为与现在一致：返回「设备离线」错误。

## 9. server 生命周期

切换后 server 不再持有任何运行中的循环，它的启动和关闭必须不影响 runner 上的任务：

- **关闭**：不再停止会话、不再把会话置为 INTERRUPTED（去掉现有 `app.py:200-218` 的 `stop_all_and_wait` 一类逻辑）。
- **启动**：不做「把运行中的会话置为中断」的恢复动作；会话状态以 runner 的事件为准。
- **用户操作**：停止、压缩、回答提问、rewind 等 Socket.IO / REST 入口全部改为向持有者发命令（现 `socketio_handlers.py:651-676` 直接调用 `engine.stop()`）。
- **后台任务**：沙盒回收、工作区清理、快照回收等任务在处理某个会话前，先检查它是否有 runner 租约；有租约的会话不动。定时任务、消息队列、房间唤醒、运营分析等改为发送 StartRun。
- **长时间没有存活的 runner**：server 定期检查 runner 注册表，超过 10 分钟无存活实例时，将运行中和正在恢复的会话置为 INTERRUPTED 并提示用户。

## 10. 升级与故障场景

| 场景 | 行为 |
|---|---|
| server 升级 | runner 继续执行；事件继续写日志和 Redis；调用 server 工具得到错误结果，由智能体自行决定；系统提示词沿用上一步、环境变量用 run 内缓存；server 起来后按日志 `seq` 补发 |
| runner 升级 | 新旧 runner 并存；旧 runner 排空，逐会话在配对边界交接；不设强制中断的时间上限 |
| 单个会话出错 | 每个会话的 goroutine 捕获自身异常，只结束该会话的当前 run；进程不退出 |
| 卡住 | LLM 连续 15 分钟无输出时取消并重新请求一次，再次卡住则以错误结束该 run；工具超过自身超时加 1 分钟时以超时错误作为结果 |
| runner 进程退出 | 容器按重启策略拉起；新进程扫描已失效实例的 `runner:{id}:sessions`，逐个取得文件锁接手，按第 7 节规则继续 |
| 同一会话反复恢复失败 | 连续 3 次失败后停止自动恢复，置为 INTERRUPTED，提示用户可点「继续」 |
| 长时间没有存活的 runner | 见第 9 节；沙盒命令继续执行，输出保留，用户点「继续」后可取回 |
| Redis 不可用或重启 | 见第 3 节：不开始新 step，当前 step 写完日志后等待；恢复后重建租约，server 从日志补发 |
| daemon 重启 | 输出已落盘，按调用 ID 接回；`boot_id` 变化触发 runner 重新握手 |

## 11. 实时推送与补发

- 浏览器的续传游标就是事件日志的 `seq`。现有 `after_sequence` 字段（`socket_schemas/__init__.py:63`）沿用这个名字，含义改为日志 `seq`；它今天既没有被 server 读取，也没有被 SDK 发送（`agent-session.ts:2268-2295`），需要两侧一起实现。现有 bridge 内存里的 `stream_sequence` 与此无关，不再用于续传。
- 订阅时 server 先从日志补发游标之后的持久事件，再接上 Redis 实时事件，按 `seq` 去重。
- 按 CLAUDE.md，续传能力先做进 SDK（`@blade-hq/agent-client`），内置 Web 使用 SDK 的实现；撤回未完成 step 的半截输出也同样先进 SDK。

## 12. 一次性切换

本期不存在 Python 循环与 Go runner 并存的阶段。切换这一次允许停机；切换完成后，runner 与 server 的每次升级都按第 7、10 节做到不中断。

- **开发期**：Go runner 代码按 PR 规划（见 `tasks.md`）逐步合入 main，但在切换版本之前不接入生产路径，用 runner 级测试环境验收；生产继续运行现有版本，不引入按会话分流的开关。
- **切换版本**：同一个版本里接入全部启动入口、删除 Python 智能体循环代码。升级时停掉所有运行中的任务、再启动新版本，由部署侧负责（与现在的升级行为一致），不需要额外开发。
- **因此不需要**：Python 侧写 `seq/gen`、Python 参与 Redis 租约、两套循环之间的差分测试或互相接手。
- **历史会话**：切换前写下的记录没有 `seq/gen`。读取时按行号补齐序号、世代号视为 0；RunSpec 由 server 按会话元数据生成（第 6 节），所以用户在旧会话里继续发消息时由 Go runner 直接接着执行。
- **native 会话**（Codex 等）今天本就不经过 Python 智能体循环（`socketio_chat_handlers.py:1066-1104` 直接派给 daemon），不进入 runner；历史写入见第 4 节。
- **daemon 会话**（执行环境是用户自己的电脑）今天用 Python 循环加 `DaemonSandboxProvider`。切换版本必须支持，不得有功能回退，做法见第 8 节。
- **切换前 server 侧仍值得做的修复**（与循环无关，切换后继续有效）：沙盒端口池回收、沙盒用到时才启动。针对 Python 循环本身的优化不做。

## 13. 协议兼容纪律

server 升级频繁、runner 很少升级，同一个旧 runner 要对接多个新版本的 server：

- 命令、查询、事件、日志记录一律**只增不删**：新字段可选；旧字段、旧命令在仍有旧 runner 运行时不得删除。
- 读方忽略未知字段与未知记录类型。
- **不引入版本校验或协商**，与 CLAUDE.md 对 SDK↔Server 的约束保持同一取向。
- 用一组固定的协议样本（命令、查询、事件、日志记录各若干条）做回归测试：server 和 runner 各自必须能处理对方旧版本的样本。

## 14. 部署形态

| 形态 | 组成 | 要点 |
|---|---|---|
| DGX Spark | server、runner、Redis、沙盒 | 与大内存单机结构相同 |
| 大内存单机（300 人同时对话） | server、runner（单进程，每个会话一个 goroutine）、Redis、沙盒 | 配合 #3143 列出的沙盒侧与轮询侧优化 |
| 多机（后续） | 多个 runner 分布到多台机器 | 本期不做；文件锁互斥不再适用，届时另行设计 |

需要交付给部署侧的内容：runner 镜像与启动命令、健康检查接口、需要挂载的共享卷、与 server 之间的内部鉴权配置、Redis（含离线镜像、密码、AOF）、runner 自动重启策略。部署配置在 `blade-hq/blade-service-deployer` 中完成（`box-deploy` 已停止维护）。

## 15. 测试与验证策略

- **功能验收**：用 `web/e2e-sdk` 与一组覆盖主要能力的真实会话场景（普通对话、提问、子智能体、计划、压缩、后台任务、工作流、daemon 会话、headless）在 Go runner 上跑通；每个能力都比较实时事件投影与历史接口投影，逐字段一致。
- **交接与恢复**：在压测环境中，于随机时刻对 runner 执行排空、强杀、Redis 重启、server 重启，校验日志序号连续、无重复工具执行、无丢失消息、会话最终状态正确。
- **观测场景**：模拟 LLM 按真实速率流式输出，300 会话并发 30 分钟，记录完成情况、延迟与内存。结果只记录，不作为发布的通过条件；发布只要求上面两项正确性验收通过。

## 16. 可观测性

沿用现有三层做法（`docs/observability.md`）：指标、tracing、profiling。

- **指标**：runner 在内部端口提供 Prometheus `/metrics`。Go 网关用与合并 Python 指标相同的方式（`ba/internal/metrics/python.go` 的文本拼接），把 runner 的指标并入 8020 的 `/metrics`，因此不新增采集目标，盒子巡检脚本也不用改。指标清单见需求 10；标签不含会话、用户等无界字段。
- **沿用指标名**：现在由 Python 智能体循环产生的 `blade_agent_chat_*`、`blade_agent_stage_duration_seconds`、`blade_agent_llm_delta_*`、`blade_agent_stream_first_delta_seconds` 在切换后改由 runner 以同名输出，现有看板继续可用。Socket.IO、HTTP 相关指标仍由 server 提供。
- **端到端事件延迟**：runner 在每个事件上写入产生时间，server 在推送给浏览器时计算延迟并记录。
- **健康检查**：存活检查与就绪检查分开；排空中的 runner 就绪检查不通过，不再领取新 run。
- **tracing**：支持 OpenTelemetry 与诊断 JSONL，不支持 Langfuse 与 Helicone（切换后这两种方式下线），span 覆盖 run、step、LLM 请求、工具执行；结构化日志带 `session_id`、`run_id`、`trace_id`，便于与 server 日志关联。
- **profiling**：内部端口提供 Go pprof，取代 py-spy；配置了 Pyroscope 时可选接入。

## 17. 安全

- runner 独立容器，不在用户沙盒中，不挂 Docker socket；沙盒生命周期操作全部留在 server。
- 模型发起的文件读写与命令一律经沙盒或用户电脑上的 daemon 执行，runner 不执行模型给出的命令或路径（第 2 节）。
- runner 直接访问的平台文件按会话 ID 计算路径，经固定根目录解析，拒绝符号链接越界；验收包含路径越界与跨会话访问的负向测试。
- 凭据只经带鉴权的内部查询获取、只存内存；不进日志、不进 Redis。
- Redis 只在内部网络可达并启用密码。
- 沙盒 daemon 只接受带该沙盒专属令牌的请求，防止跨用户在别人的沙盒里执行命令。沙盒内部的进程本来就能执行命令，不作为防护对象（按 CLAUDE.md，强制隔离只用于跨用户等平台安全边界）。

## 18. 本期不做什么

- 不改 Socket.IO 传输协议，也不在本期由 Go 接管 Socket.IO（仍按 #2201 的阶段推进）。
- 不做「用原生工具替代 CLI」的范围调整，相关的工具调用分布统计也不在本期。
- 不做多机调度与共享存储；本期每台机器只有一个服务中的 runner。
- 不做 Python 循环与 Go runner 并存、按会话灰度或互相接手。
- 不做性能数值达标：延迟、内存等只监测，后续单独优化。
- runner 不支持 Langfuse、Helicone 两种 tracing 方式。
- 不启用工具审批：与现状一致（sandbox 会话目前未启用审批），runner 本期不实现审批流程。

## 19. 对 #2201（Go 迁移总方案）的影响

本设计调整了 #2201 的两条原则：

1. #2201 写明「不引入 Redis」；本设计为 runner 与 server 的通信统一引入 Redis。
2. #2201 要求「每一片只做行为等价移植」，并按竖切片逐步切流；核心循环这一片改为按本设计的协议重新设计，并在一个版本内一次性切换，不经过 Python 与 Go 并存的阶段。

其余阶段划分与切流方式不变。

## 20. 评审遗留设计补充

以下来自 #3144 的 Codex 评审，已确认采纳，细节记录在对应子 issue 中：

- 技能编辑器线性 rewind（Truncate）之后，追加一条带新纪元（epoch）的截断记录；`seq` 继续单调递增、不复用；客户端看到纪元变化即重新加载历史。（#3149）
- `runs:pending` 与会话命令流在确认后删除条目（XDEL），并设置长度上限，避免无限增长。（#3150）
- 临时增量（token、工具输出增量）使用独立顺序号（所属 step 的 seq 加增量序号）；按 `(session_id, seq)` 去重只作用于持久事件。（#3150）
- server 事件消费者按会话记录已处理到的 `seq`，发现缺口（例如 Redis 不可用期间只写了日志的事件）时从日志补读，保证 sessions 状态表等业务表最终一致。（#3150）
- 每用户并发上限改为以 runner 持有的会话租约统计，不再依赖 server 进程内 `session_activity_lease` 的心跳（server 升级时心跳会消失）。（#3150）
- 临时增量不参与按 `seq` 去重（见 #3150）。（#3151）
- 续传时先记下 Redis 流位置（或先订阅），再读日志补发，最后合并并按 `seq` 去重，避免两步之间的事件丢失。（#3151）
- Python 版 SDK `agent-kit-python`（`src/blade_agent_kit/_socket.py:280-285,392-396`）目前用 `stream_sequence` 发送 `after_sequence`，需与 TS SDK 同步改为日志 `seq`。（#3151）
- daemon 执行 ID 使用 `(session_id, tool_call_id)` 组合：LLM 生成的 tool call ID 不全局唯一（`qwen_35_xml_tool_calls.py:206-213`、`llm/repair.py:210-215`），同一持久容器里的不同会话可能撞 ID。（#3152）
- 现有 `runtime_fence` 打开新世代时会取消旧世代的执行（`cancelOlderRuntimeExecutions`）。runner 接手时的世代推进不能取消在途命令：新世代接管旧世代的执行并允许接回，只拒绝旧世代发起的新调用。（#3152）
- 文件写操作（Write/Edit）也走按调用 ID 执行的通道，daemon 记录每个调用的结果，接手时按调用 ID 取回，不重放。（#3152）
- runner 指标并入网关的 `/metrics` 时，不能输出与网关重复的 `go_*`、`process_*` 指标族，改用带 runner 前缀的名字或区分标签，否则 Prometheus 会拒绝整次采集（`ba/internal/metrics/metrics.go`）。（#3154）
- 清理任务判断会话是否在运行，以会话日志的文件锁为准（非阻塞尝试加锁，拿不到说明有持有者），不以 Redis 租约是否存在为准，避免 Redis 重启期间误清理。（#3158）
- 收尾动作（计划收尾、记忆命中计数等）按「可重复执行」设计；`run_end` 用于避免正常交接时重复，不引入发件箱。（#3159）
- 交接顺序：先投递续跑，再释放文件锁与租约，最后移出持有集合；新 runner 领取后拿不到锁则稍后重试。（#3159）
- 排空由 SIGTERM 触发（不设 Drain 命令）；部署侧停止旧容器时设置足够长的停止等待。（#3159）
- 排空卡住（例如某会话 goroutine 死锁）时，运维可直接结束旧进程，锁随进程释放，按崩溃恢复流程接手。（#3159）
- runner 启动时除扫描 `runner:{id}:sessions` 外，还向 server 查询数据库中状态为运行中的会话作为兜底索引（防 Redis 数据丢失）。（#3159）
- 协议新增命令的发布约定：需要新命令的功能，先升级 runner 再启用 server 侧功能；runner 遇到不认识的命令时发出「不支持」事件，不静默丢弃，由 server 提示。不引入版本校验。（#3161）
