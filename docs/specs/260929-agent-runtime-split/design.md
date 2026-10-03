# 技术设计：智能体运行时独立化

需求与本期边界见 [requirements.md](requirements.md)，任务拆分见 [tasks.md](tasks.md)，调研结论见 #3143。设计基线 commit：`93c0e465e`。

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
  Runner -- 查询：上下文、平台工具、凭据、富文件转换、daemon 会话转发 --> Server
  Runner -- 持锁写入 --> Log
  Server -- 读取；无持有者时持锁写入 --> Log
  Runner -- 直连 --> LLM[LLM 网关]
  Runner -- 直连，令牌 --> Daemon[沙盒内 blade daemon]
  Server -- 生命周期：创建、休眠、回收 --> Sandbox[用户沙盒容器]
  Daemon --- Sandbox
```

- **runner 只放机制，经常变的内容和业务都留在 server。** 近两个月 main 共 1277 次提交，其中狭义循环 `core/runtime` 只有 19 次，而 engine、编排、沙盒、会话等 host 层合计四五百次。
- **本期每台机器同一时刻只有一个服务中的 runner 进程**；只有在 runner 升级排空期间，新旧两个进程短暂并存。
- **只保证计划内升级无感**。runner 意外崩溃时会话置为中断，不自动续跑；由此不需要崩溃窗口上的持久化屏障、恰好一次协议或接回机制。

## 2. 切分线

| 放进 runner（机制，很少变） | 留在 server（内容与业务，经常变） |
|---|---|
| 核心循环：LLM 调用、响应解析、工具分发、暂停与终止 | 系统提示词、Skill、Solution、Role 的内容 |
| LLM 流式客户端（连接池、单层重试、会话亲和头） | 模型目录与配置、用户凭据 |
| 上下文组装与投影机制（现 `prompting/assembler.py`、`context_projector.py`、`open_step.py`） | 各 Context 原子的数据来源（现 `ContextServices` 的 fetcher） |
| 压缩机制（token 预算、摘要调用、归档；含对话结束时的自动压缩） | 平台工具与会话 MCP 工具；PDF 转换 |
| hook 执行机制（匹配、预算、合并语义） | hook 集合（资源仓安装的 hook 包） |
| 事件日志写入 | 投影、历史接口、Socket.IO 推送、搜索索引、业务表 |
| 执行通道：直连沙盒 daemon；daemon 会话经 server 转发 | 沙盒生命周期：创建、端口、home 卷、休眠、回收 |
| 子智能体（fork）的运行 | 会话元数据、状态表、消息队列、容量控制；非交互 run 的结算 |

说明：

- `prompting/types.py` 的 `ContextServices`（由 `orchestrator/chat.py:428-594` 填充）是现成的切分缝；runner 侧实现为「向 server 查询」，投影决策留在 runner。
- 看板、发布、知识库、记忆、房间、浏览器、远程电脑等平台能力今天就是沙盒里的 blade CLI 回调 server REST；runner 只需注入 `BLADE_API_URL/TOKEN/SESSION_ID`。
- 投影与压缩机制放在 runner，修改它们需要升级 runner；这两块改动不多且与事件日志强相关，接受这一代价。

### 2.1 文件访问按会话执行环境分流

| 文件 | 沙盒会话 | daemon 会话（用户电脑） |
|---|---|---|
| 事件日志、会话元数据、压缩归档、skill_data 快照、图片资产 | runner 经共享卷直接访问 | 同左（这些在服务器侧） |
| 工作区文件（含 `PLAN.yaml`、模型要读写的文件） | 经沙盒 daemon | 经 server 转发到用户电脑 daemon |

runner 自己不按模型给出的路径读写共享卷；共享卷上的路径由会话 ID 计算，经固定根目录解析（复用 `ba/internal/host/workspace`），拒绝越界与跨会话访问。

### 2.2 现有工具的执行位置

| 工具 | 执行位置 | server 升级期间 |
|---|---|---|
| Bash、Write、Edit、Ls、Grep | 执行环境（沙盒 daemon / 用户电脑 daemon） | 沙盒会话照常；daemon 会话得到错误结果 |
| BgBash | 既有支持后台任务的沙盒执行环境 | 沙盒会话照常 |
| Read（纯文本） | 执行环境 | 同 Bash |
| Read（图片） | 执行环境读字节，runner 做模型能力判断、缩放与资产外置（与现有 `tool_host/file_ops.py:715-845` 语义一致） | 沙盒会话照常 |
| Read（PDF） | 执行环境读字节，交给 server 转换（现有转换能力留在 server） | 得到错误结果 |
| Read（Office） | 在执行环境调用 `officecli view`（与现状一致，含旧格式提示与截断语义） | 同 Bash |
| AskUserQuestion、update_plan、submit_result、html_render | runner 本地 | 照常 |
| ExitPlanMode | runner，经执行环境读 `PLAN.yaml` | 沙盒会话照常 |
| Agent（子智能体）、workflow:run | runner（workflow 的脚本在执行环境运行） | 沙盒会话照常 |
| ReadSkill、CD、WebSearch、WebFetch、会话 MCP 工具 | server | 得到错误结果 |

升级时 runner 只在配对边界交接，不会重做已开始的工具，因此不需要为这些工具定义幂等或恢复策略。

这里沿用各执行环境已有的能力范围：用户电脑的 `DaemonSandboxProvider` 从未实现
`BackgroundProvider`，旧 `Sandbox.start_background` 也会明确拒绝；Docker 沙盒内部的
驻留 daemon 与用户电脑 daemon 不同，不借此次切流增加后者的后台生命周期。
Windows daemon 的 Grep、Office、hook 在切流前已使用 POSIX helper，本期没有新增其
PowerShell 兼容能力。Bash/BgBash 的每次环境按会话快照 → description → 调用 env 合并，
只传本次执行副本；后台启动仍最后设置平台自己的 `BLADE_BG_ROOT`。

## 3. Redis 的用法

Redis 负责传输、路由和短期缓冲：持久事件以事件日志为准，会话状态以 server 数据库为准，写入互斥以文件锁为准。**尚未被领取的 run 与命令只存在于 Redis 中**，Redis 开启 AOF（每秒刷盘）；Redis 异常丢失这部分数据属于意外故障，该命令丢失或对应会话中断，不做额外补偿，界面不得把未领取的消息显示为已在运行。

| 用途 | 结构 | 投递与确认 |
|---|---|---|
| 待领取的 run | Stream `runs:pending`，消费组 `runners`；条目带 `kind` | **`kind=start`**（新 run）：取得会话锁后先查日志——已有同一 `run_id` 的 `run_start` 说明是重复投递（例如投递方丢了响应后重试），直接确认、不做任何处理——原 run 可能仍在运行或正在交接，崩溃只由下面的接管规则与孤儿会话检测判断；没有才写入 `run_start`，然后确认并删除（XACK + XDEL）。**`kind=resume`**（计划内交接的续跑，沿用原 `run_id`，并带上交接点 `step_end` 的 `log_seq`）：取得会话锁后先核对日志末尾的运行控制记录仍是这条 `step_end`——之后已有 `step_start` 或 `run_end` 说明是重复投递，直接确认；核对通过后不写 `run_start`，从该 `step_end` 继续，然后确认并删除。未确认的消息由存活 runner 接管，**只接管领取者的 runner 注册表键（`runner:{id}`）已经过期的条目**（`XPENDING` 查出领取者，确认已失效后再 `XCLAIM`）；领取者仍在注册表中（例如新 runner 领到续跑后正在等旧 runner 释放文件锁）时不接管，不论等待多久。被接管说明领取它的 runner 已经失效，按崩溃处理：`resume` 先做上面同样的日志末尾核对，末尾已不是交接点 `step_end`（重复条目已被别人续跑或 run 已结束）就只确认；只有 `start` 且日志里还没有该 `run_start`（尚未产生任何副作用）可以正常开始；其余（`start` 已写 `run_start`、末尾仍是交接点的 `resume`）置为中断后确认 |
| 会话命令 | Stream `sess:{sid}:cmd` | 持有者读取；命令执行或写入日志后确认并删除；按命令 ID 去重（写入日志的记录带命令 ID）。无持有者时命令留在流中（server 的写入规则见 4.3）。该流不用消费组，确认即删除；同一时刻只有一个持有者，新持有者取得会话后从流的开头读取所有尚未删除的条目（前一个持有者读了但没来得及确认的也在其中）；日志里已有对应命令 ID 的直接确认，针对 run 的命令按目标 `run_id` 规则处理，重放是安全的 |
| 会话事件 | Stream `sess:{sid}:evt`，按长度裁剪 | 可丢弃的实时缓存；持久事件以日志 `log_seq` 为准 |
| 会话租约 | String `sess:{sid}:lease` = runner 实例 ID，带过期 | 获取、续期、释放用 Lua 比较后设置；用于路由与「谁在处理」，写入互斥由文件锁保证 |
| runner 注册表 | Key `runner:{id}`，带过期，定期心跳 | 心跳消失即判定实例失效 |

裁剪只删除已确认的条目；未确认的积压通过指标暴露，不静默丢弃。

**Redis 不可用时**：runner 已持有的会话继续推进（写入互斥靠文件锁，不依赖 Redis），持久事件照常写日志、暂不发布；新的 run 与用户输入要等 Redis 恢复。恢复后 runner 重建租约，server 从日志补读。

## 4. 事件日志

沿用现有 `session.jsonl`（`host/sessions/history.py`），格式**只增不改**。

### 4.1 新增字段与记录

- **`log_seq`**：会话内单调递增、永不复用的日志序号，覆盖所有记录类型与所有 loop（子智能体记录与根循环写在同一个 `session.jsonl`，旧版 `subagents/*.jsonl` 只读）。它与现有 UI 投影里的 `sequence`（只在产生可见 turn 时自增，`ba/internal/host/projections/builder.go:1410-1437`）是两个不同字段，互不替代。
- **运行控制记录**：
  - `run_start`：本次 run 冻结的 RunSpec（不含密钥和可调用对象）。
  - `step_start` / `step_end`：配对边界；`step_end` 记录 step_index、turn_limit、turn_id、branch_tip，供交接后续跑。
  - `loop_started` / `loop_ended`：子智能体的完整描述（冻结的 system prompt 或其输入、工具子集、LLM 配置、剩余轮数、父历史 branch_tip），取代只在内存的 `_fork_pause_registry`（`engine.py:335`），使子智能体等待用户回答时也能跨进程交接。
  - `run_end`：run 结束。
- **截断**：技能编辑器的线性 rewind 物理删除后续记录（现 `history.py:489-545`）。执行时在同一次原子替换里写入一条 `truncate` 记录，带新的纪元号与截断前的最高 `log_seq`；之后的序号从该高水位继续，不复用。客户端看到纪元变化即重新加载历史。
- 旧会话（切换前写下、没有 `log_seq`）读取时按行号补齐。

### 4.2 写入互斥

- 所有写入都必须持有会话的**旁路锁文件** `.session.jsonl.lock`（现有 Python 与 Go 已共用它：`host/sessions/image_migration.py:15-37`、`ba/internal/host/sessions/image_lock_unix.go`）。不能对 `session.jsonl` 本身加锁：截断与迁移会原子替换该文件，锁会跟着旧 inode 失效。
- runner 持有会话期间一直持有这把锁；加锁只用非阻塞方式，拿不到就视为「在别人手里」，稍后重试，线程不会卡住。锁出问题只影响该会话。
- 进程退出时操作系统自动释放锁。文件锁只在同一个 Linux 内核内可靠：会写日志的进程必须在同一台机器、挂载本地卷。
- 先写日志、成功后再发布到 Redis。取得锁后先截掉残缺的最后一行。
- **每个会话只有一个顺序写入器**：runner 内按会话设一把互斥锁，分配 `log_seq`、追加整行、发布到 Redis 在同一个临界区完成；并行子智能体等并发来源只提交待写记录，不自行写文件。
- 读取历史不加锁。
  Python 读取若恰好停在末尾 UTF-8 码点中间，只解析最后一个换行符之前的完整行，等下次读取补齐；不改写文件。完整行中的非法 UTF-8 仍报错，完整但未换行的合法 JSON 仍可读取。
- 异步业务入口（例如 Skill 上传）将 history 获取和同步写入完整放到 worker，收到持久回执后才在原 event loop 发 tool bridge 事件。producer 取消时沿用既有 cancellation-safe 等待，完成这次写入及回执事件后再传播取消，不重试或重复提交。
- 原生 Windows 保留既有历史 guard 能力：Python 与 Go 对同一旁路文件使用 `LockFileEx` 的非阻塞独占 `[0, 1)` 锁，只有锁冲突算 busy，不在加锁前写入占位字节。Python 逐级打开并检查目录句柄，打开锁文件期间禁止父目录被写入或重命名，拒绝重解析点；随后只保留锁文件句柄。Windows 宿主的 Docker/WSL2 Linux 容器部署仍遵循上述同 Linux 内核要求。原生互斥、释放和 junction 边界由独立 Windows CI 实跑，不以 Linux mock 或交叉编译代替。

### 4.3 写入方规则

一条规则：**会话有持有者时，由持有者写；没有持有者时，写入方持锁直接写。**

- server 侧的写入（新建会话的 header、对话结束后的标题与后续建议、记忆提取产生的记录、rewind、模式切换、注解、回收提示等）：会话被 runner 持有时发 `AppendRecord` / `Truncate` 命令，由 runner 追加；无持有者时 server 持锁直接写，同样分配 `log_seq`。完整清单是任务的交付物，需按调用关系逐一列出。
- **是否有持有者以会话锁判断，不看租约**：server 先非阻塞尝试会话锁，拿到就直接写；拿不到才发命令。任何一方（runner 或 server）拿到会话锁后，都先处理命令流里尚未删除的条目，再做自己的事——这样即使命令恰好在持有者释放锁前后发出，也会被下一个拿锁的一方处理。server 另有定期检查（由 daemon worker 执行）：命令流里有积压、但会话锁无人持有的会话，由 server 拿锁处理掉积压，避免之后没有新 run 时命令一直挂着。
- native 会话不进入 runner，始终由 server 按上述规则持锁写入。
- 切换版本删除读取时的图片迁移（Python `load()` 的 `migrate_locked`、Go `MigrateImages`），存量在切换停机窗口用一次性离线迁移命令处理；切换前保持现状。

### 4.4 临时增量

token 增量、`tool:result:delta` 只进 Redis 事件流，使用独立的顺序号（所属 step 的 `log_seq` 加增量序号），不参与按 `log_seq` 的去重；允许丢失，历史加载时由完整记录替代。

## 5. 会话归属

- runner 持有会话的时间跨度是「从领取 run 到 run 结束或交接」。**对话结束时的自动压缩由 runner 在写完 `run_end` 之后、释放会话锁之前完成**（现状是 `chat:end` 后另起异步任务，`orchestrator/chat.py:711-725`）；期间新消息的 StartRun 等锁，rewind 作为命令发给持有者，先取消进行中的压缩再截断，与现有 rewind 取消/等待压缩的语义一致（`chat.py:2030-2057`）。
- 取得会话 = 同时取得文件锁与 Redis 租约；释放时先释放锁再删租约。
- 同一会话同时只能有一个 run（与现有 `orchestrator/chat.py:772-774` 一致）。
- 每用户并发上限以 Redis 中各 runner 持有的会话租约统计，不依赖 server 进程内的心跳（server 升级时心跳会消失）。检查上限与获取会话租约在同一个 Lua 脚本里原子完成（每用户一个按过期时间排序的有序集合），并发领取同一用户的多个 run 不会超出上限，对应现有 `activity_lease.py:76-104` 的按用户串行判断。
- 多机阶段文件锁不再适用，届时另行设计；本期不为它预留抽象。

## 6. runner 与 server 的协议

**命令（server → runner，经 Redis）**

| 命令 | 要点 |
|---|---|
| StartRun | 带 `run_id`；覆盖所有启动入口（见任务 12） |
| StopRun | 带目标 `run_id`；用户主动停止，语义同现在的取消；被停止的工具以「已停止」完成配对 |
| AppendInput | 带目标 `run_id`；运行中插话（提问回答不走这个命令，见第 7 节） |
| AppendRecord / Truncate | 会话有持有者时 server 的历史写入（见 4.3） |

排空由 SIGTERM 触发，不设 Drain 命令。手动压缩只在会话空闲时允许（运行中按现状拒绝，`chat_compaction.py:130-133`），因此不是命令，而是投递一个压缩用的 StartRun：runner 领取、持锁完成压缩后写 `run_end`。

针对某个 run 的命令（StopRun、运行中插话）带目标 `run_id`，持有者只对当前正在运行的同一 run 执行。目标 run 已经结束时：StopRun 直接确认丢弃；插话按「run 已结束时到达的插话」处理，与现状一致（#3155 中明确）。这样无持有者期间留在流中的命令不会作用到之后的其他 run。

**查询（runner → server，内部 HTTP，带服务间鉴权）**

| 查询 | 要点 |
|---|---|
| GetRunSpec | run 开始时获取；结果写入 `run_start`，交接后沿用 |
| RenderSystemSections | 每个 step 刷新系统提示词；server 不可用时沿用上一步 |
| LoadContextAtoms | `ContextServices` 各项的远程版本 |
| CallPlatformTool | 执行留在 server 的工具；server 不可用时直接返回错误结果。工具在 run 中需要写历史的（如 `CD` 的 `workspace_change`，`tool_host/workspace.py:282-304`），server 不自己写，而是把要追加的记录随结果返回，由持有会话的 runner 在配对工具结果之前追加；追加失败按日志写入失败处理（写入器失效、run 中断），不会出现「结果已返回、记录没写」 |
| ConvertRichFile | PDF 转换；server 不可用时返回错误结果 |
| ValidateSubmitResult | headless 结构化输出的校验（现 `ChatRequest.submit_result_validator` 是可调用对象） |
| ResolveToolEnv | 沙盒命令的环境变量；run 开始时获取，run 内缓存。其中按本次消息确定的运行环境（`runtime_env`，如 `seat_ip`、应用运行变量；现为 server 进程内的 `RuntimeEnvStore`，`deps.py:312-325`）可能含密钥（例如用户设置的 `API_KEY`，`RuntimeEnvStore` 不区分），**不写入 `run_start` 或日志，也不以明文进入 Redis**：server 收到消息时用内部服务密钥做 AES-GCM 加密，随 StartRun 条目交给 runner（解决多 worker 下由哪个 worker 保存的问题）；runner 解密后只存内存；计划内交接时旧 runner 同样加密后放进 `kind=resume` 条目。Redis 与 AOF 中只有密文，密钥不进 Redis。加密约定统一在一处实现：密钥由内部服务密钥经 HKDF 派生（专用标签，不直接复用鉴权密钥），每段密文使用随机 12 字节 nonce 并与密文一起存放，以 `session_id` 与 `run_id` 作为附加认证数据（AAD），密文被挪到其他会话或 run 时解密失败。启动收敛补投的 run（server 写入回答后、投递前崩溃）没有原条目，不带本次运行环境，runner 照常运行，缺少的变量由工具结果体现、智能体自行处理；这一窗口极短，不为它另存加密引用 |
| DaemonCall | daemon 会话的命令执行与文件读写，由 server 转发给用户电脑 daemon（沿用现有 RPC）；请求带 `session_id`，server 由会话绑定解析 daemon 并核对其 `user_id` 与会话所属用户一致，不以请求里的 daemon 标识作为授权依据 |
| GetCredential | 网关模式下的用户 PAT；**每个 run 开始时获取一次，只在 runner 内存保留到 run 结束**，因此 server 停机期间 LLM 步骤照常推进 |

GetRunSpec 在本地编译模型思考参数时，明确不支持的关闭开关或档位返回 HTTP 422，复用 runner 的非重试输入错误结算：普通请求写 `failed` / `invalid_request` 终态并确认投递，之后可提交合法请求。仅转换 `_reasoning_decision` 的确定性校验错误；其他查询故障仍为服务端错误，429 / 5xx 保留领取前重试。内部 HTTP 错误正文不写入历史；不增加取消状态机或新的错误传输协议。

**RunSpec**：以现有 `ChatRequest`（`orchestrator/chat_types.py:14-40`）与各启动入口的参数为基线，逐字段标明：可冻结的数据、密钥引用、可调用对象（改为 server 查询）。RunSpec 总是由 server 按会话元数据生成，因此切换前的历史会话无需旧的 `run_start` 也能继续对话。

**事件（runner → server，经 Redis）**：运行生命周期、流式增量、持久记录通知、压缩、状态迁移、工具副作用、子智能体与暂停、计划进度、LLM 用量。

**server 侧事件消费者**：

- 按 `(session_id, log_seq)` 幂等更新投影、sessions 状态表、搜索索引等；同一数据库里的表更新与消费进度放在同一事务提交，不同存储各自记录进度。
- 发现 `log_seq` 缺口时从日志补读。
- **对话结束后的收尾**（标题、后续建议、记忆提取）由消费者处理 `run_end` 时触发（收尾需要的计划状态由 runner 在 `run_end` 中带上快照，daemon 会话的 `PLAN.yaml` 在用户电脑上，server 不直接读）：与消费进度同事务写入一条待收尾记录，收尾完成后删除；server 启动时处理残留的待收尾记录。各项收尾本身检查结果是否已存在，重复执行无副作用。这样 server 升级期间结束的 run 也会补做收尾。
- 遇到 `truncate` 记录时，先按截断后保留的日志**重建该会话的全部派生数据**（投影、会话状态、搜索索引等），再推进消费进度，避免已删除的内容残留在派生数据中。
- 进程内等待指定 run 终态的日志观察器也跟踪**实际打开文件**的身份与大小：原子替换（包括同长或更长替换）或文件缩至已读位置之前时，从头重读并重建提交结果、整理记录等观察缓存；未换行的尾部下次重读，终态仍严格匹配 `run_id`。
- **启动时主动收敛**：扫描两类会话——数据库中非终态的会话，以及历史文件修改时间晚于**上一次完整收敛扫描开始时间**的会话——与日志末尾比对并补齐。这个时间只在一次扫描中所有候选会话都成功消费后才更新（记录的是该次扫描开始的时间），不随单个会话的消费进度推进，避免 A 会话推进进度后掩盖 B 会话未消费的写入。

**后台命令完成唤醒**：runner 持续扫描后台任务存储，对已完成、未通知的任务投递 StartRun（background-completion）。扫描跳过有持有者的会话（运行中的 loop 会在轮次边界自己消费完成通知，与现有 `_engine_runtime.py:869-882` 在会话运行时不唤醒一致）；取得会话锁后再检查一次该任务是否已通知，已通知则直接确认、不开始 run。为避免升级时新旧 runner 同时扫描造成重复唤醒：唤醒 run 的 `run_id` 由通知 ID 确定；领取时日志里已有同一 `run_id` 的 `run_start` 则视为重复、直接确认；进入排空的 runner 停止扫描。领取时先写 `run_start`（去重标记），再写入唤醒输入，最后标记已通知；因此被接管时「尚未写 `run_start`」确实意味着唤醒输入尚未写入。按重复处理时，若日志里还没有该通知的唤醒输入（runner 在写入 `run_start` 与唤醒输入之间崩溃），先补写唤醒输入再标记已通知，但不再开始新的 run——该会话已按崩溃置为中断，用户点「继续」时智能体能看到这条完成通知；这样同一通知不会被反复投递，也不会丢失。

**非交互 run**：看板任务、定时任务、运营分析、headless SDK 调用由 server 发 StartRun 并在进程内等待 `run_id` 对应的 `run_end` 事件后结算。`run_end` 事件携带终态结果，字段与现有 `ChatResult` 对齐：`status`、`finish_reason`、`structured_result`（已经 ValidateSubmitResult 校验）、`error`；各调用方的字段映射、超时与取消规则在 #3157 中逐一列出。server 重启时这些等待丢失，按边界约定：server 启动时把各调用方记录中**所有仍处于「运行中」的非交互记录**（看板任务、定时任务、运营分析等）一律标记为中断或失败，与现状一致；对应的 run 若仍在运行则发 StopRun。停机期间已经结束的这类 run 同样标记，不补做结算。

## 7. 计划内升级：配对边界交接

```mermaid
sequenceDiagram
  participant Old as 旧 runner（收到 SIGTERM）
  participant R as Redis
  participant L as 事件日志
  participant New as 新 runner
  Old->>R: 退出 runs:pending 消费组，就绪检查失败
  Note over Old: 等待在途工具（含子智能体）全部返回
  Old->>L: step_end
  Old->>R: 写入 runs:pending（kind=resume，原 run_id）
  Old->>L: 释放文件锁
  Old->>R: 删除租约
  New->>R: 领取续跑，取得租约
  New->>L: 取得文件锁，读取日志重建状态
  New->>L: step_start
```

- 交接只在配对边界进行；子智能体对父智能体是一个工具，在它返回之前父会话不会交出。排空不设强制中断上限。
- 先投递续跑（`kind=resume`，沿用原 `run_id`）再释放锁：新 runner 若先领到续跑而锁尚未释放，按非阻塞加锁稍后重试；续跑不写新的 `run_start`。续跑一旦投递，交接即视为已提交：旧 runner 此后即使在释放锁和租约之前意外退出，新 runner 照常领取并续跑——这时会话已停在配对边界、状态一致，续跑是安全的，属于「意外退出一律中断」的明确例外，不另加提交标记。
- 交接是协作式的，不能用取消实现：现有取消路径会触发计划进度收尾、多消费一次插话等副作用（`core/runtime/loop.py:1706-1715`）。
- 续跑前新 runner 重新获取所有只在进程内存里的执行凭据：LLM 凭据（GetCredential）、工具环境变量中的凭据（ResolveToolEnv，含动态生成的 `BLADE_API_TOKEN`）与沙盒 daemon 令牌，这些都不写入日志；本次运行环境（`runtime_env`）从 `kind=resume` 条目中的密文解密恢复。
- 续跑（`kind=resume`）是 Go runner 自己的同一 run 恢复路径：读取 `run_start` 快照、最后一个完整 `step_end` 与分支 tip，恢复 step 序号、剩余轮数与上下文，保留原 `run_id`，不走新 run 的开场步骤。现有的 `start_reason="parent-continuation"`（`fork_resume.py:506-535`）是子智能体返回后开启新父循环的路径，不能当作交接原语使用。
- 等待用户回答提问（含子智能体的暂停）时，run 已以「等待输入」状态结束（与现状一致），runner 不再持有会话，不涉及交接。用户回答时，server 按 4.3 的写入规则把回答写入日志（此时无持有者，持锁直写），再投递 StartRun（`kind=start`），由任意 runner 根据 `loop_started` 等持久记录恢复父智能体与被暂停的子智能体。`run_id` 由提问的工具调用 ID 确定，并写在回答记录里（新协议的回答才带这个字段）；写入与投递分别去重：日志里已有同一回答时不重复写入，但只要还没有该 `run_id` 的 `run_start` 就照常投递（重复投递在领取时按 `run_start` 去重），因此写入回答后、投递前 server 出故障，重试或启动收敛发现「回答记录带 `run_id`、但没有对应 `run_start`」的会话时会补投；切换前写入的旧回答不带这个字段，不参与补投。
- 切换前正处于子智能体提问暂停的会话：暂停状态只存在 Python 进程内存里（`_fork_pause_registry`），切换后无法恢复，与现在 server 重启后的行为一致——用户回答时提示「上一次等待确认的问题状态已失效，请重新发起该步骤后再继续」（`fork_resume.py:620`），不做迁移。主智能体的提问暂停不受影响（回答后按日志开启新 run）。
- 若某个会话排空卡住（例如缺陷导致 goroutine 不返回），运维可以直接结束旧进程，相关会话按崩溃处理（置为中断）。

## 8. 执行通道

### 8.1 沙盒会话：runner 直连沙盒 daemon

现状：沙盒命令由 server 的 Python 进程调 Docker exec 执行；沙盒 daemon（`builtin/clis/blade-cli/internal/daemon/`）是可选路径，默认关闭。

本方案：

- 沙盒命令与文件读写一律经沙盒 daemon 执行，runner 主动连接。daemon 增加 TCP 监听（端口发布方式参照 browserd / appmirrord），支持多路复用、流式输出与取消。
- 每个沙盒一个令牌：由内部鉴权密钥（部署时自动生成并持久化在共享卷，见任务 2）对沙盒容器 ID 做 HMAC 得到，经环境变量注入 daemon；任何 server 或 runner 实例都能按容器 ID 重新算出，因此 server 替换、runner 交接后仍能连上已在运行的 daemon，令牌本身不存储；daemon 只接受带正确令牌的请求。
- daemon 由 server 在创建或唤醒沙盒时拉起（server 有 Docker 权限）。
- 切换前创建的持久沙盒容器没有 daemon 端口映射，端口映射只能在创建时指定：沿用现有「持久容器缺端口映射时重建一次」的机制（`sandbox/docker.py:786-830`，`/root` 用户数据随卷保留，等同一次冷启动），切换版本中 daemon 端口是必需的，缺它的持久容器一律重建；切换停机窗口内由部署侧先停止全部沙盒容器，保证重建不会强杀用户正在运行的进程。
- 不做按调用 ID 的持久化与接回：server 升级不经过这条通道，runner 升级在配对边界交接，runner 崩溃按中断处理。
- 不再使用 Docker exec 的原因：runner 不应挂载 Docker socket（等同宿主 root）。

### 8.2 daemon 会话：经 server 转发

runner 通过 server 的 `DaemonCall` 使用现有 `/ws/daemon` 连接与现有 RPC。server 升级期间调用直接得到错误结果，由智能体自行处理。已发出的命令可能仍在用户电脑上运行，错误结果必须明确告诉智能体「结果未知、命令可能仍在执行」，由它先确认状态再决定是否重试；这是本期边界约定的例外，不引入 daemon 侧取消确认协议。

### 8.3 工具超时

工具超过自身超时再加 1 分钟时，runner 向执行通道发取消。收到 daemon 明确的「已停止」确认后，以超时错误完成配对并继续；**执行通道断开或无法确认停止时，结束当前 run 并置为中断**，由用户点「继续」，不在命令仍可能运行时推进下一个 step。（daemon 会话在 server 升级期间调用得到错误属于已确认的例外，不在此列。）

## 9. server 生命周期

- **关闭**：不再停止会话、不再把会话置为中断（去掉现有 `app.py:200-218` 的 `stop_all_and_wait` 一类逻辑）。
- **启动**：不再把交互式会话批量置为中断；执行 6 节的事件收敛；对非交互 run 按现状停止并标记。
- **单点执行**：启动收敛、周期对账、孤儿会话检测这类不区分用户的全局扫描，多 worker 时只由 daemon worker 执行（沿用 `worker_roles.is_daemon_worker()`）；消费者本身按 `(session_id, log_seq)` 幂等，单点只是避免重复扫描与重复写入中断记录。
- **用户操作**：停止、压缩、回答提问、rewind 等入口改为命令（现 `socketio_handlers.py:651-676` 直接调用 `engine.stop()`）。
- **后台清理**：沙盒回收、工作区清理等处理会话前先非阻塞尝试会话锁，拿不到说明有持有者，不处理。
- **孤儿会话检测：server 定期检查数据库中处于「运行中」的会话，若其会话锁连续超过 2 分钟没有任何进程持有，就置为中断，并以业务语言提示「服务暂时不可用，任务已暂停，恢复后可点继续」。** 判断依据是会话锁本身，不依赖 Redis 中会过期的租约，因此覆盖 runner 崩溃、长时间没有 runner、Redis 数据丢失等情况；计划内交接时锁的空档只有几秒，不会触发。

## 10. 故障处理

| 场景 | 行为 |
|---|---|
| 单个会话出错 | 每个会话的 goroutine 捕获自身异常，只结束该会话的当前 run |
| LLM 卡住 | 连续 15 分钟无输出时取消并重新请求一次，再次卡住以错误结束 |
| 工具超时 | 见 8.3 |
| runner 进程退出 | 容器自动拉起；它持有的会话由孤儿会话检测置为中断（第 9 节）；未确认的 `runs:pending` 消息按 3 节规则处理 |
| 长时间没有 runner | 同上，由孤儿会话检测处理 |
| Redis 不可用 | 见第 3 节 |

崩溃后，沙盒里仍在运行的命令继续运行到结束或超时；用户点「继续」开启新的 run，未配对的旧工具调用按现有修复逻辑处理（`llm/repair.py`）。

## 11. 实时推送与续传

- 续传游标是日志 `log_seq`，使用新字段 `after_log_seq`；不复用现有 `after_sequence`（Python SDK 用它发送另一种序号），旧客户端行为不变。
- 订阅顺序：先订阅 Redis 事件流并记下位置，再从日志补发游标之后的持久事件，最后合并实时事件并按 `log_seq` 去重，避免两步之间的事件丢失。
- **Redis 恢复后补推已有订阅**：server 为每个有订阅的会话记住最后推送给浏览器的 `log_seq`；Redis 从不可用恢复时，对这些会话从该位置起按日志补推持久事件，再接回实时流。这样 Redis 故障期间结束的 run 也能在已打开的页面上显示出来，不依赖用户刷新或重连。
- **持久记录与界面事件**：实时流保留原始持久记录及 `log_seq`；实时消费与历史重建对提问回答、计划状态、压缩等记录使用同一转换，派生投影和 `task:updated` 等界面事件。runner 不为已落盘的终态再发一条只有实时流存在的事实事件；压缩进行中的 `compaction:start` 和未落盘的失败提示仍可作为临时事件。
- 子智能体的 `loop_started`、`loop_ended`、`child_pause` 与 `run_timing`，工作流的 `workflow_run_started` / `workflow_run_ended`，以及后台完成唤醒输入中的任务快照都遵守同一转换：实时与历史产生相同字段的投影或界面事件。子智能体结束、工作流结束和后台完成不另发仅存在于实时流的终态事件。模型增量、工作流步骤/日志与后台任务启动提示表示进行中的状态，可保留临时事件。
- **计划文件并发**：同一 run 的前台 Write/Edit 和后台计划评审共用会话内 `PLAN.yaml` 互斥锁。评审模型按初始内容判断；模型返回后在锁内重读，内容已变化则丢弃本次判断，避免旧快照覆盖前台修改。
- 按 CLAUDE.md，续传与撤回未完成输出先做进 SDK（`@blade-hq/agent-client` 的 `AgentSession` 与 `SessionHub` 状态订阅），内置 Web 使用 SDK 的实现。headless 调用属于非交互 run，不在续传范围。

## 12. 一次性切换

- **开发期**：Go runner 代码按 PR 规划逐步合入 main，在切换版本之前不接入生产路径，用 runner 级测试环境验收。
- **切换版本**：同一个版本里接入全部启动入口、删除 Python 智能体循环。升级时停止运行中的任务由部署侧负责，并在停机窗口执行一次性离线图片迁移。
- **历史会话**：没有 `log_seq` 的记录按行号补齐；RunSpec 由 server 按会话元数据生成，因此可直接继续对话。
- **native 会话**：不进入 runner，不纳入无感升级。
- **daemon 会话**：切换版本必须支持，功能与切换前一致（8.2）。

## 13. 协议兼容纪律

- 兼容窗口只覆盖计划内升级时实际并存的**相邻两个版本**（新 server 与旧 runner、新 runner 与旧 server），以及旧的历史记录读取；不做更长期的向前兼容。在窗口内，命令、查询、事件、日志记录只增不删，读方忽略未知字段与未知记录类型；旧命令在其调用方全部升级后可以删除。
- **不引入版本校验或协商**。
- 需要新命令的功能，先升级 runner 再启用 server 侧功能；runner 遇到不认识的命令时发出「不支持」事件，不静默丢弃。
- 用一组协议样本做回归测试，只覆盖上述相邻版本的升级顺序。

## 14. 部署形态

| 形态 | 组成 |
|---|---|
| DGX Spark | server、runner、Redis、沙盒 |
| 大内存单机（300 人同时对话） | server、runner（单进程，每个会话一个 goroutine）、Redis、沙盒 |
| 多机（后续） | 本期不做 |

交付给部署侧：runner 镜像与启动命令、健康检查、共享卷挂载、内部鉴权（密钥自动生成，不要求人工配置环境变量）、Redis（离线镜像、密码、AOF）、runner 自动重启。部署配置在 `blade-hq/blade-service-deployer`。

**runner 升级顺序**（部署脚本必须按此执行，不能用单服务 `docker compose up -d` 直接替换）：先启动新版本 runner 容器并等其就绪 → 向旧 runner 发 SIGTERM → 等待旧 runner 排空退出（不设上限，运维可强制结束，强制结束时其会话按崩溃处理）→ 清理旧容器。新旧两个 runner 只在这段时间内并存。

## 15. 测试与验证策略

- **功能不回退**：用 `web/e2e-sdk` 与覆盖主要能力的真实场景验收，至少包括：普通对话、提问、插话、子智能体（含暂停）、计划模式（沙盒与 daemon 会话）、压缩、hook、headless 输出、工作流、后台命令完成唤醒（原 run 已结束）、Read 的纯文本/图片/PDF/Office、daemon 会话、看板与定时任务。每项比较实时投影与历史投影逐字段一致，并与切换前结果对照。
- **计划内升级**：在 box 上，于会话处于 LLM 流式中、沙盒命令执行中、子智能体运行中、等待提问回答时，分别升级 server 与 runner，确认 loop 不中断、无重复与丢失、浏览器补发正确、业务表收敛。
- **故障**：强杀 runner（包括停得比租约过期时间更久）后会话约 2 分钟内置为中断且可继续；Redis 重启后继续；被接管的续跑消息置为中断。
- **观测场景**：300 会话并发 30 分钟，只记录。

## 16. 可观测性

- **指标**：runner 内部端口提供 `/metrics`，由 Go 网关按合并 Python 指标的方式（`ba/internal/metrics/python.go`）并入 8020 的 `/metrics`；runner 不输出与网关重名的 `go_*`、`process_*` 指标族。
- **沿用指标名**：`blade_agent_chat_*`、`blade_agent_stage_duration_seconds`、`blade_agent_llm_delta_*`、`blade_agent_stream_first_delta_seconds` 切换后由 runner 同名输出。
- **端到端事件延迟**：runner 在事件上写入产生时间，server 推送时计算延迟。
- **健康检查**：存活与就绪分开；排空中就绪检查不通过。
- **tracing**：OpenTelemetry 与诊断 JSONL；结构化日志带 `session_id`、`run_id`、`trace_id`。
- **profiling**：内部端口提供 Go pprof。

## 17. 安全

- runner 独立容器，不在用户沙盒中，不挂 Docker socket。
- 模型发起的文件读写与命令一律经执行环境执行（2.1、2.2）。
- 凭据只经带鉴权的内部查询获取、只存内存；本次运行环境需要跨进程传递，只以内部密钥加密后的密文经 Redis 传递。
- Redis 只在内部网络可达并启用密码。
- 沙盒 daemon 只接受带该沙盒专属令牌的请求，防止跨用户执行；沙盒内部进程不是防护对象（CLAUDE.md 信任模型）。

## 18. 本期不做什么

- runner 意外崩溃后的自动续跑。
- native 会话的无感升级；daemon 会话在 server 升级时保住在途命令；非交互 run 在 server 升级时继续。
- 多个 runner 同时服务、多机调度与共享存储。
- Python 循环与 Go runner 并存、按会话灰度。
- 由 Go 接管 Socket.IO（仍按 #2201 推进）。
- 「原生工具替代 CLI」的范围调整。
- 性能数值达标（只监测）。
- Langfuse、Helicone；工具审批。
- Python SDK（agent-kit-python）的续传改造。

## 19. 对 #2201（Go 迁移总方案）的影响

1. #2201 写明「不引入 Redis」；本设计为 runner 与 server 的通信统一引入 Redis。
2. #2201 要求「每一片只做行为等价移植」并逐步切流；核心循环这一片改为按本设计重新设计，并在一个版本内一次性切换。

## 20. P6 交互与计划进度的评审修正

- 同一模型响应里，`AskUserQuestion` 成功暂停或 `submit_result` 成功提交后，其余工具调用仍各写一条错误结果以完成配对，但不再执行。手动压缩的 `run_start` / `run_end` 标为压缩 run；业务状态投影忽略这组终态，回答查找跳过它，避免待答卡片被压缩覆盖。
- 回答与故障补投以当前历史分支为准。控制记录没有分支父节点，因此用当前分支的消息和启动时冻结的 `branch_tip` 关联 `run_start` / `run_end`；已回溯的回答不发起新 run。旧 run 结束后才到达的插话留到持有者的配对边界写入；未来 run 的命令保留在命令流。
- 计划进度使用独立的快速模型 profile。非密钥请求参数冻结在 RunSpec，服务商 URL、密钥、请求头和自由请求体只经 `GetCredential` 返回并留在 runner 内存。工具或文本触发的评审在单个后台 worker 中合并处理；退出前等待队列并做一次 finalize。worker 只计算并写计划文件，日志追加仍由主循环串行完成。模型消息经与主请求相同的推理字段转换，并裁剪工具文本、参数和图片。
- 规划模式写 `PLAN.yaml` 前校验并编号，编辑后的内容在落盘前校验；不合法的编辑不改变文件。计划进度更新用 `yaml.Node` 改已有 status 节点，保留字段顺序、注释和现有缩进。headless 的模型异常与轮次上限均在 `run_end` 写结构化结果。提交校验的校验器描述只从服务端持久配置读取，调用方不得覆盖。

### P6 线上评审补充：压缩与分支恢复

- Context projector 与模型历史共用 `sessions.FoldCompactionEntries`，规则沿用 Python `ContextBuilder._apply_compaction_folding`：普通压缩移除摘要范围内的快照 Context，由 projector 补发；`forced_retry` 和 diff Context 保留。`VisibleContextEntries` 继续用于压缩预算的当前轮次保留，不再作为 projector 判断已注入的依据。自动、手动和强制重试样本由 Python 对照测试校验，补发后再次投影不重复。
- 父历史快照的工具配对同时读取内存中的 `[]llm.ToolCall` 和 JSON 恢复后的 `[]any`。只补齐确实缺少的结果，已有成功输出保留；不改变快照存储格式或子循环生命周期。
- 内部 runner 续跑配置按显式 `branch_tip`（未提供时取活动分支）追溯祖先，以祖先节点实际所属的非手动压缩 run 选择冻结配置。`run_start.branch_tip` 是运行前锚点，兄弟 run 可以共用，不能单凭它属于祖先链就继承。利用单写者已有的 `run_start` / 同 `run_id` 的 `run_end` 区间关联普通历史节点；下一次 start、rewind / truncate 截断所属区间，旁注不作为所属证据。部分回退仍保留所属节点时沿用该 run；没有产生节点的 run 只有在最后一次分支选择之后开始、实际起点恰为当前所选 tip、且后续 step 控制没有推进证据时才沿用；实际起点优先使用首个 `step_start.branch_tip`，没有 step 时使用冻结锚点，以覆盖领取前排空写入后刷新 tip 的情况。旧历史没有有效 run 控制（包括缺少 `run_id` 的不完整 start）时仍使用会话默认配置，不推测运行归属，显式输入（包括 false / null）优先。run-spec、Context 和模型凭据查询共用此解析；仍在 worker thread 中一次读日志、线性扫描，不增加 IO 或持久状态，不把凭据写入 RunSpec。Go writer / loop → Python Engine → Go 模型请求的回归覆盖两种 headless 方向、显式选择、保留兄弟分支、线性回退及 run 中途回退。

本补充不接入生产路径，不改 Python 智能体循环，不新增运行开关或历史格式。真实部署切流与跨进程端到端仍由 P9 验收。
