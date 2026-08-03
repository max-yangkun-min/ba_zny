# 后台任务重设计

> v5（终版）· 已合并 Codex 三轮对抗性评审，并按"复杂度是否换来用户可感知价值"做过一轮减法。
> 交付方式：单个 PR。外部参考与被否决的备选见同目录 `decision-record.md`，本文只保留结论。

## 零、生效范围与产品假设

**产品假设（已与用户确认）：用户会发起长任务然后关掉页面走开。**

这条假设原本支撑 A6 的对账扫描器。实施后 A6 因持续产出缺陷被删除（见 A6 节），该假设现在只体现为一条如实记录的代价：重启后没人重开的会话，其后台任务跑完不会主动唤醒智能体。

### 生效范围

本设计的所有保证都限定在：**A0 探针通过 + session 未被删除 + 该 session 由当前服务实例持有**。

跨实例语义（owner 路由、内部 chat RPC）已明确移出本 PR（见 C0 与第八节）。文中「一个 session 一个轮询循环」「队列串行」「启动对账」「`queued_count`」全部是单实例内的语义，不承诺跨实例成立。

## 一、系统界限

所有决策从这张表推导。凡是智能体拿到事实就能自己判断的，后端一律不做分支。

### 平台必须确定性保证的不变量

承诺按实际能兑现的强度写，不画满。

| 不变量 | 强度限定 | 智能体为什么做不了 |
|---|---|---|
| 状态单调，终态**跨重启**不回退 | 唯一允许的终态迁移是 `lost → 真实终态`（见 A4） | 同一任务先报 done 后报 running 时，它无法分辨谁对 |
| stop 只在确认进程已停止后才报成功 | 无限定 | 没有进程视角 |
| **身份校验不通过时绝不发送信号** | 这是"不会杀错进程"的可兑现版本；校验与 kill 之间的极窄 TOCTOU 见 A3 | PID/PGID 复用是内核事实，不可见 |
| 完成通知至少一次进入 history | 崩溃窗口内可能重复一次，**重复优于丢失** | 通知丢了它不会"发现自己没被通知" |
| **后台完成通知与 chat 的 history 写入严格串行** | 只覆盖这两类；`answer_agent_question` / `switch_mode` / workspace_change 等既有的队列外 append 不在本 PR 收敛范围 | 并发写会损坏数据 |
| 单用户 / 单容器的后台资源有界 | 是租户级隔离，不是宿主级总量保证 | 不知道自己占了多少 |
| 重启后仍能看见、停止 | 限定于零节的生效范围；**主动通知不保证**（A6 已删除） | 它的上下文本来就会丢，平台不能跟着丢 |

### 交给智能体自主判断的

| 决策 | 平台提供的事实 | 平台**不做** |
|---|---|---|
| 失败/lost 后重试、换方案还是放弃 | 状态、退出码、终止原因、日志路径 | 不自动重试、不做退避 |
| 前台跑还是后台跑 | `Bash` / `BgBash` 两个工具 | 不自动判定、不超时转后台 |
| 同时起几个任务 | 并发上限，超限返回明确错误 + 当前列表 | 不替它排队、不静默降级 |
| 读不读日志、读多少 | `blade bg logs --tail/--offset` | 不自动把日志塞进上下文 |
| 是不是卡在交互提示上 | "输出已 N 秒没增长" + 日志尾部 | **不做提示符正则匹配**（Claude Code 用 `(y/n)` 正则猜，属于把语义判断硬编码进后端，不采纳） |
| 收到完成通知后做什么 | 一条有界 `system-notification` | 不自动汇报、不自动清理 |

**判据**：新增后端分支前先问「智能体拿到事实能不能自己判断」。能，就只给事实。

### 一条边界修正

`lost`（进程可能还活着）不能直接甩给智能体重试——旧进程若还在写同一份文件，重试会造成并发写和重复副作用。因此平台的义务是：**`lost` 之前必须先穷尽可验证的终止手段**（A3/A7），只有在身份锚点确实消失、无法再安全 kill 时才报 `lost`，并在提示里明确"进程可能仍在运行"。是否重试仍由智能体决定。

## 二、问题分层

| 层 | 缺陷 | 症状 |
|---|---|---|
| **A. 执行真相** | 状态同时存在于 `BgStreamState`、`SandboxBgTracker._tasks` 和磁盘，三者无主从 | stop 三种矛盾结论；重启后任务消失 |
| **B. 交付语义** | 「读日志」与「已通知智能体」压成同一个 `_output_read` | 看一眼日志，智能体再也收不到通知 |
| **C. 会话协调** | 9 个入口各自判断忙碌，依据还不一致 | 第二轮 `chat:end` 被丢；后台唤醒撞 already running |

实现顺序 A → B → C，同一 PR 交付。

## 三、执行面（A）

### A0. 前提校验，而不是猜测部署形态

整套「文件即真相」依赖 host 能直接读到 bind mount 里的控制文件。不去检测 `DOCKER_HOST` 是否指向远程（unix socket 转发看起来也是本地，检测不可靠），改为**探针**：

provider 装配时在容器内写一个 canary 文件，host 侧读。读不到就**只关闭 `BackgroundProvider` 能力**并给出明确错误，前台 `Bash` 不受影响。不做静默降级到 `docker exec cat`——两条读路径就是两份真相。

已核实：仓库内 box-deploy / b212 部署模板均挂载 `/var/run/docker.sock` 并注入 `BLADE_AGENT_HOST_DIR`，同宿主；`daemon_provider` 本来就没实现 `BackgroundProvider`，不属于被本设计新打断的路径。

### A1. wrapper 自己当进程组组长

这是 v3 相对 v2 最重要的改动。v2 校验 wrapper 的 pid、却 `kill -pgid`，两个身份锚点不一致，wrapper 被 OOM 杀掉时会留下平台明确拒绝管理的活孤儿。

改为 **wrapper 即进程组组长**：host 用 `setsid <wrapper> <bg_id> <nonce> <cwd>` 启动，wrapper 的 `pid == pgid == sid`。用户命令作为它的子进程留在同一进程组。

于是：**校验的对象和击杀的对象是同一个**。

wrapper 职责（约 30 行），**顺序不能变**：

1. **先安装 `trap` SIGTERM**，再做别的。晚于第 3 步安装就会有信号打空的窗口
2. `exec >> combined.log 2>&1`，早期失败（cwd 不存在、无执行权限）也有可读原因
3. 原子写 `pgid`（就是 `$$`）
4. 启动用户命令为子进程（不设 `ulimit -f`，理由见 A5）
5. `wait` 子进程，**并在 `wait` 返回后确认子进程真的消失**
6. 原子写 `result.json`

trap 的三条硬约束（Codex 第 3 轮）：

- trap 内**只 kill 子进程 pid，绝不向 `-$$` 转发** —— wrapper 自己在这个组里，转发等于自杀，result.json 就写不出来了
- 转发前先 `trap '' TERM` 屏蔽重复信号，再 `wait`
- **`wait` 返回不等于子进程已退出**：捕获到信号会让 `wait` 立即返回，此时子进程可能仍然活着。若就此写出 `result.json`，host 会把它当成停止已确认从而跳过 KILL 升级，对外报成功而进程还在跑。必须循环重试直到 pid 确实消失

wrapper 本身不 `exec` 别的程序，所以 `/proc/<pgid>/cmdline` 稳定包含 `bg_id` 和 `run_nonce`。

host 侧改用 `exec_start(detach=True)`，发出即不管。删除 `BgStreamState`、reader thread、`_start_exec_poller`、`_cancelled` 标志、stream 关闭时的 `exec_inspect` 兜底。

### A2. 终态不猜 signal

Codex 第 2 轮的 P0：POSIX shell 的 `wait` 只能拿到 `128+signal`，`sh -c 'exit 143'` 和被 SIGTERM 杀死完全同值（已实测）。v2 的 `signal` 字段**在 shell 里不可能可靠填写**。

不猜。改为记录两个**平台自己知道**的事实：

- `stop_request.json`（host 写）：`{ reason: "user_stop" | "session_teardown", requested_at }`
- `result.json`（wrapper 写）：`{ run_nonce, exit_code, signal_forwarded: bool, ended_at }`
  - `signal_forwarded`：wrapper 的 trap 是否真的触发过，不是对退出码的反推

分类（按顺序命中）：

| 条件 | 状态 |
|---|---|
| `exit_code == 0` | `succeeded` |
| `signal_forwarded` 且 reason=`user_stop` | `cancelled` |
| `signal_forwarded` 且 reason=`session_teardown` | `cancelled` |
| 其余 `exit_code != 0` | `failed` |

三个显式选择，写进文档以免以后当 bug 修：

- **命令 trap 了 TERM 并干净退出 0 → `succeeded`**，即使我们发过 stop。理由：进程自己声明成功，平台不推翻。UI 上表现为"点了停止，但任务已经成功完成"，是真实情况。

### A3. 身份校验：单一锚点

- host 生成 128-bit `run_nonce` 写进 `meta.json`，并作为 argv 传给 wrapper
- **存活探测**：读 pgid leader 的 cmdline，校验含本任务的 `bg_id` + `run_nonce`
  - Linux 容器：`/proc/<pgid>/cmdline`
  - `LocalSandboxProvider`（macOS/Windows 无 `/proc`）：`ps -o command= -p <pgid>`
  - 抽象成 provider 上的一个「身份校验」方法，两种实现
- **停止前必须先校验**，不匹配则判定原进程已不存在，**绝不发 kill**
- kill 之后**再校验一次**，确认打的是同一个身份

**探测结果是三态，不是布尔**（Codex 第 3 轮）：

| 结果 | 含义 | 允许的动作 |
|---|---|---|
| `match` | cmdline 含本任务 nonce | 可以发信号 |
| `mismatch` | 进程不存在，或 cmdline 不含本任务 nonce | 判定原进程已消失；不发信号 |
| `unknown` | `docker exec` 失败、容器不可达、命令超时 | **只保持当前状态并重试，绝不据此合成终态** |

把 `unknown` 当成 `mismatch` 会在 Docker 抖动时把还在跑的任务误判成 `lost`，是必须避免的错误方向。

一次 `docker exec` 用一个小 shell 循环批量校验同容器的全部待定任务。

**残余风险如实记录**：校验与 kill 之间存在极窄的 TOCTOU 窗口（wrapper 恰在此刻退出且 pgid 立刻被复用）。因为 wrapper trap 了 TERM、不会瞬间消失，窗口在实践中接近于零。彻底消除需要 `pidfd_open` + `pidfd_send_signal`，**不在本 PR 范围**，记为已知改进方向。

### A4. 状态推导：合成终态也落盘

```
读 bg 目录  →  （必要时）批量身份校验  →  状态
```

| 条件 | 状态 |
|---|---|
| `result.json` 存在 | 按 A2 分类 |
| 无 result，无 `pgid`，创建时间 < 启动宽限期 | `starting` |
| 无 result，无 `pgid`，超过启动宽限期 | `failed(start_failed)` → 落盘，原因取日志尾部 |
| 无 result，探测 `match`，`stop_request.json` 存在 | `cancelling` |
| 无 result，探测 `match` | `running` |
| 无 result，探测 `unknown` | **保持上一次状态**，重试 |
| 无 result，探测 `mismatch` | 重读一次 result.json；仍无 → `cancelled`（曾请求 stop）/ `lost` → 落盘 |

v2 的 `exited_pending_result` 把内部探测细节暴露成产品状态，已取消。改为**探测 `mismatch` 后立即重读一次 `result.json`**，关闭「进程已退出但 rename 尚未被观察到」的竞态。wrapper 先 rename 再退出，这一次重读就够。

#### 合成终态用独立文件，不做 CAS

v2 的合成终态只在内存里，而 A6 说重启纯扫描恢复，于是重启后终态回退。Codex 第 3 轮进一步指出：若让 host 和 wrapper 都往 `result.json` 写，就需要一个"只提交一次"的 CAS 原语，而并发 status 查询、对账、探测失败都会让它变复杂。

**不做 CAS，改用两个互不相干的文件名：**

| 文件 | 唯一写者 |
|---|---|
| `result.json` | wrapper |
| `result.synthesized.json` | host |

读取优先级固定：`result.json` 存在就用它，否则用 `result.synthesized.json`。两个写者永远不写同一路径，竞态从根上消失，不需要任何原子提交原语。

由此产生**唯一允许的终态迁移**：`lost → 真实终态`。host 合成 `lost` 之后 wrapper 迟到写出真实结果时，状态会从 `lost` 变成 `succeeded`/`failed`。这不是回退，是把"不确定"纠正为事实——`lost` 的语义本来就是"我们跟丢了"。除此之外终态一律固化。

状态机：`starting → running → cancelling → 终态`。`lost` 如实汇报，不压成 `failed`。

### A5. 探测成本与预算

- **完成信号**：轮询 host 侧 bind mount 里 `result.json` 是否出现。纯文件操作，1 秒一次，**一个 session 一个轮询循环**
- **身份校验**：走 `docker exec`，同容器批量，间隔 ≥15 秒，仅对无 `result.json` 的任务；显式查询 status 时可立即触发
- **容器不存在**：短路，非终态任务重读一次 result 后判 `lost`
- **单任务日志上限**：**已删除**。原方案用 wrapper 里的 `ulimit -f`，但它的内核语义是限制该进程写的**所有文件**，不只是我们的日志——一个正常产出大构建产物的任务会被 SIGXFSZ 打死。磁盘边界改由下面的容器级预算单独承担
- **每用户/每容器总量上限**：默认 2 GB。**两处都要**：准入时拒绝新任务，轮询时终止本会话中日志最大的任务（reason=`log_budget`，终态为 `failed(log_budget_exceeded)` 而不是 `cancelled`，否则智能体分不清是资源上限还是用户按了停止）。只做准入是挡不住的——已被放行的命令可以继续无限写。

  **已知缺口**：轮询依附于 session runtime，而 runtime 是懒装配的。server 重启后，没人打开的会话不会有轮询，其任务可以继续写到容器磁盘满。这是删除 A6 对账器的直接代价，与「重启后不主动唤醒」同源。真正的修法是日志专用的有界写入槽（不能用 `ulimit -f`，它会连产物一起限制），或一个独立于 registry 生命周期的常驻监控——两者都超出本 PR
- **并发上限**：默认 8，**按用户/容器计**，不是按 session。Codex 指出容器按用户共享（`_docker_provider_utils.py:29` 的 `build_provider_container_name` 显式 `del ... session_id`，已复核属实），per-session 限额不构成宿主保护。超限时 `BgBash` 返回明确错误 + 当前任务列表，由智能体自己决定停哪个

### A6. 对账扫描器 · 已从范围中删除

#### 为什么需要它：一个明确的产品假设

**用户会发起长任务然后关掉页面走开。** 这是本节存在的唯一理由，已与用户确认。

如果典型用法是盯着屏幕看，那么"重启后仍能被通知"只在极窄的窗口里有价值，本节可以整节删掉——可见性靠下面的 `list` 改造就够了。因为假设成立，所以必须做。**以后若产品形态变了，这一节应该跟着被重新评估。**

#### 保留下来的那一半

`list_background_tasks` **不依赖 runtime 已装配**——现在 `_get_bg_manager` 返回 `None` 就返回 `[]`，导致重启后 REST/CLI 都看不到任务。改为 runtime 不在时直接扫描目录返回只读快照。**这一条独立于对账器，是「重启后任务可见可停」的真正实现，已保留。**

runtime 装配时扫描该 session 的 bg 目录、按 A4 重建索引这一部分同样保留：损坏/半写的任务目录隔离跳过并记日志，不中断整个 session 的恢复。所有控制文件一律 `write .tmp + rename`。

### A7. stop 只报真话

```
1. 校验身份；不匹配 → 走 A4 判定，不发 kill
2. 原子写 stop_request.json（重复 stop 幂等）
3. 置 cancelling，广播
4. kill -TERM -<pgid> → 宽限期 → 仍匹配则 kill -KILL -<pgid>
5. 每次 kill 后重新校验身份，确认打的是同一个
6a. 确认停止 → 终态，返回成功
6b. 超时仍存活 → 保持 cancelling，返回失败 + 具体原因
```

**KILL 会把 wrapper 一起打死。** 子进程忽略 TERM 时会走到第 4 步的 `kill -KILL -<pgid>`，wrapper 在同一个组里，来不及写 `result.json`。这不是缺陷，是预期路径：此时探测转为 `mismatch`，host 依据已经持久化的 `stop_request.json` 写 `result.synthesized.json`，终态为 `cancelled`。所以 `stop_request.json` 必须在发信号**之前**落盘（第 2 步），顺序不能调。

删除「强制伪造终态」整条路径（现有 `forced["status"] = "failed"` 是所有停止不一致的根源）。注意区别：合成终态是**有持久依据**的判定，伪造终态是没依据的猜测。

### A8. session 删除时的未确认停止：不引入 tombstone

v2/v3 曾设计一套 tombstone：把未确认停止的任务搬到用户级 `_tombstones/` 目录，再配一个独立回收器。**砍掉。**

理由：触发条件是"stop 超时未确认"**且**"用户同时删除 session"，双重低频；代价却是一个新目录层级 + 一套搬运逻辑 + 一个独立扫描器。

改为最小方案：

- 删除 session 时，对未确认停止的任务**保留其 bg 目录原地不动**（其余任务目录正常删除）
- 这些目录带着完整的 `meta.json` + `pgid` + `stop_request.json`，身份校验字段本来就齐
- **没有组件会自动回收它们**（A6 已删除）。删除操作会在日志中如实记录未确认停止的任务数量与原因；这些进程随持久容器重建被清掉
- **不阻塞用户的删除操作**；删除结果里如实告知"有 N 个后台进程未能确认停止，将在后台继续回收"

没有搬运、没有新目录概念、没有独立组件。

### A9. 任务归属沿协议传递

`meta.json` 记录 `owner`（主会话或某个 fork 子智能体 id）：

- fork 子智能体结束 → stop 归属于它的任务
- headless 会话 `submit_result` 终止 → stop 该会话全部任务
- 主会话删除 → 走 A8

Codex 指出 `CommandRunner.run_background()`（`core/protocols/execution.py:83`）没有 owner 参数。**owner 必须从 loop / tool context 一路确定性传到 provider**，不能让智能体填、也不能从 description 反推。协议要加这个参数。

## 四、交付面（B）

### B1. marker 的含义严格定义为「已持久化进 history」

Codex 第 2 轮质疑：history append 成功 ≠ 智能体处理了；若那轮 chat 被 `chat:stop` 取消，通知躺在 history 里没人响应，而 marker 已阻止重试。

**这里保留原设计，但把语义写死。** 通知是一条持久化的 history 消息，不是一次性推送。那一轮被停了，下一轮 chat 构建上下文时 LLM 仍然会看到这条 `system-notification`。这与「用户发了消息但那一轮被停了」是同一回事，不需要特殊补偿。

所以 marker 的含义是 **"已持久化进 history"**，不是 "已被处理"。文档写死，避免以后有人按后者去改。

投递顺序不可颠倒：

```
1. 追加 system-notification 进 session history（持久化 JSONL）
2. 追加成功后，原子写 bg 目录下的 notified marker
```

崩溃在两步之间 → 重启后重发一次（重复优于丢失）。反过来会丢通知。

补偿：启动对账时扫描 history 尾部若干条，把已出现的 `notification_id` 补写 marker，把崩溃窗口造成的重复压到几乎为零。

### B2. 一任务一通知，幂等靠稳定 id

Codex 指出 v2 的合并通知会造成「一条 history 对多个 marker」的部分提交，无法实现按任务幂等。**采纳，砍掉合并。**

- `notification_id = f"{bg_id}:{run_nonce}"`，一对一。用 `run_nonce` 而不是 v3 写的 `terminal_revision`——后者既没定义、也与"砍掉持久 revision"的决定矛盾（Codex 第 3 轮）。`run_nonce` 本来就在 `meta.json` 里持久存在
- append 前先查 marker，命中就跳过
- 通知带：task_id、状态、退出码、终止原因、描述、日志路径、日志尾部若干行。**不带全量输出**

代价是多个任务同时完成会产生多个 turn。可接受——换来的是幂等可证明。

### B3. 通知写入必须走 session 串行器

Codex 指出 `JsonlHistoryStore` 的文件锁只覆盖物理追加（`history.py:643`），branch tip 选择和内存索引更新在锁外。完成扫描器若绕过队列直接 append，会与普通 chat 并发形成错误分支。

**写死：完成通知的 history 追加是 C 节队列里的一项，不允许在队列外直接写 history。**

范围如实收窄（Codex 第 3 轮）：仓库里还有 `engine.py:576` 的 `answer_agent_question` / `switch_mode`、`agent_board.py:1277` 的 workspace_change 等**既有的队列外 append**。本 PR 只保证「后台完成通知与 chat 之间」串行，不承诺收敛这些既有入口——它们是本次之前就存在的行为，收进来会把范围再撑大一圈。PR 描述里点名，留作后续。

### B4. 三个游标分离

| 概念 | 存放 | 谁置位 |
|---|---|---|
| 已通知智能体 | bg 目录下的 `notified` marker（持久） | history 追加成功之后 |
| 日志读取位置 | **不存**，`--offset` 由调用方自带 | 无 |
| 用户已关闭这条提示 | **纯前端本地状态**，不进服务端 | 前端 |

`_output_read` 这个既当日志游标又当通知游标的集合彻底删除。

### B5. 保留策略

- 终态任务保留到 session 结束，按数量上限（最近 50 条）淘汰最旧
- 删除 60 秒 prune（现在已完成任务 60 秒后消失，导致 UI 刷新看不到、CLI 查不到、stop 报 not found）
- 上限与 prune 删除**同时**生效，不留无界期

## 五、会话协调（C）· 单实例范围

> **实施状态：本节尚未实现。** A、B、D 与 C6（bridge 按 `chat_run_id` 去重）已落地；
> C1–C5 的 `submit_run` 队列不在首个 PR 内，原因见第九节末尾。

### C0. 范围声明

本 PR 的队列只保证**同一服务实例内**的串行与不丢通知。跨实例 session 的 owner 路由与内部 chat RPC **移出本 PR**（见第六节）。

Codex 第 2 轮核实：scheduler / TaskRun 需要 await 最终 `ChatResult`，而现有 HTTP proxy（`session_route_proxy.py:59`）只能转发 Request/Response、socket proxy（`socket_session_route_proxy.py:89`）需要真实 sid 和用户 token 且不返回 ChatResult。要做就得新增带认证的内部 RPC——那是另一个设计，不该顺带塞进来。

### C1. `submit_run` + 有界 FIFO，对外契约不变

- 新增内部 `submit_run(request) -> Future[ChatResult]`
- `ChatOrchestrator.chat()` 签名与返回值**完全不变**，内部改为 `await submit_run(...)`
- 队列有界（默认 32），满了拒绝入队并返回明确错误，不无界堆积
- **纯 FIFO，无优先级、无合并**（合并已在 B2 砍掉，队列里不再有唯一的特殊调度分支）

**必须同时改 `_reserve_chat_operation`**（`_checkpoint_helpers.py:71`）。Codex 指出它在进入 `ChatOrchestrator` 之前就拒绝第二次调用，队列只加在 orchestrator 里根本不生效，「9 个入口一行不用改」不成立。这个外层互斥要么改成入队、要么去掉。

### C2. 取消语义写死

| 情形 | 行为 |
|---|---|
| 调用方取消 future，项still pending | **原子出队** |
| 调用方取消 future，项正在执行 | 取消 worker 当前执行 |
| worker 完成时 future 已取消 | 丢弃结果，不 `set_result` |
| 等待超时 | **原子出队**，future 抛明确异常。不允许出现「调用方已超时、任务稍后仍执行」 |

### C3. `chat:stop` 只停用户自己的东西

Codex 第 2 轮指出的 P0：v2 让 `chat:stop` 清空整个队列，会取消 Agent Board TaskRun 的 future；而 TaskRun 的取消分支在 DB 状态不是 `STOPPING` 时 finally 直接 return 不 settle（`_agent_board_task_runs.py:429/455`）。结果是普通用户点一下停止，能把无关看板任务永久卡在 `RUNNING`。

**采纳边界修正**：队列项带 `source`。`chat:stop` 只取消当前 run 和 `source == user` 的排队项。TaskRun / ScheduledRun / 后台完成通知不被连带取消——它们各自有自己的取消协议（scheduler 会显式 settle 为 `interrupted`，TaskRun 有 `STOPPING` 状态机）。

平台提供的是定向取消能力，不是"一键清空所有来源"这种业务策略。

返回值区分「已停止」「本来就空闲」「停止失败」。

### C4. 运行状态不新增事件

Codex 建议砍掉 `session:run_state` 五层协议（Bridge + schema + proxy + REST + 前端）。部分采纳：症状之一就是"UI 显示空闲但实际在跑"，不能什么都不做；但确实不值得新造一条事件链路。

改为：**在已有的 `chat:start` / `chat:end` payload 里带上 `queued_count`**。前端 pill 显示排队数。不新增事件类型、不改 Bridge 转发表、不改 socket schema。

server 的 `get_background_sessions()`（进程内 `dict[str, asyncio.Task]`）降级为纯缓存。

### C5. 队列的关闭协议

Codex 第 3 轮唯一的硬阻塞项：队列项带 `source` 之后，`source != user` 的项（后台完成通知、TaskRun、ScheduledRun）在 session 被删除 / runtime 释放时**没有任何人负责 settle**。现有删除路径（`_engine_session_state.py:479`、`manager.py:944`）只 stop 当前 chat、取消 wakeup task、drop runtime；而本设计又要砍掉现有那条直接 wakeup 的路径，于是这些 future 会永久悬空。

每个 session 的队列必须有显式的关闭协议，按顺序执行：

```
1. 关闭入队口（此后 submit_run 立即以 SessionClosed 失败，不再排队）
2. 取消当前正在执行的 worker，并 await 它真正结束
3. 把所有 pending 项出队，逐个以 SessionClosed settle 其 future
4. 释放 runtime
```

两条配套约束：

- **通知投递协程必须被 await，不能 fire-and-forget**。否则第 2 步返回时它可能还在写 history，与第 4 步的 runtime 释放竞态
- 关闭协议对**所有** `source` 一视同仁。这与 C3「`chat:stop` 只取消 `source == user`」不冲突：前者是 session 生命周期结束，后者是用户的一次交互操作

### C6. bridge 按 run 去重

`chat_ended` 一次性布尔量改为记录**最近一个已结束的 `chat_run_id`**（复用 `chat.py:669` 已有的 id，不新造）。队列保证串行，不需要维护不断增长的集合。

## 六、前端（D）

- **删除 `background-store`**。React Query 的 `["background-tasks", sessionId]` 是唯一缓存
- Socket 事件不再直接改 store，改为 **`invalidateQueries` 触发 refetch**。采纳 Codex 意见，不引入持久 `revision`——服务端是唯一真相，refetch 拿到的一定是最新的，不存在乱序覆盖
- **状态不再压缩**。删掉 `event-bridge.ts` 里把 `cancelled` / `lost` / `timeout` 全压成 `done` 的三元表达式
- stop 走已有的 `POST /sessions/{sid}/background-tasks/{tid}/stop`
- 「关闭这条完成提示」是前端本地状态，不回写服务端

## 七、交互体验

**智能体侧**：`BgBash` 返回值带 `blade bg status/logs/stop` 用法；通知有界、一任务一条、至少一次；`lost` 明确解释为"跟丢了，进程可能还在跑"；stop 失败返回可行动原因；并发/预算超限返回明确错误 + 当前列表。

**用户侧**：胶囊显示真实状态（含 `cancelled` / `lost`）与排队数；停止按钮走 REST；已完成任务不会 60 秒后消失；host 重启后刷新页面仍可见可停。

## 八、明确不做

- **跨实例 owner 路由与内部 chat RPC**（C0；需要新增带认证的 RPC，单独设计）
- Agent Board TaskRun 的 lease / owner / fencing 与多实例接管
- 共享工作区锁从内存迁移到 DB 租约
- 把四种「后台任务」合并成一张万能表（只共用 `submit_run` 这一个平台能力）
- 后台任务状态入库（文件即真相已解决持久化）
- 恢复 stream 实时推送（改按需 tail）
- 通知合并、持久 revision、`session:run_state` 独立事件、`exited_pending_result` 对外状态
- **独立的 tombstone 目录与回收器**，以及 **A6 对账扫描器**本身
- `pidfd` 消除 kill 的 TOCTOU（记为已知改进方向）
- 提示符模式匹配 / stall 自动判定 / 自动重试 / 自动转后台
- 新增环境变量
- 远程 `DOCKER_HOST` 支持（A0 探针失败则关闭后台能力）

## 九、必须原子的改动组合

单 PR squash merge 保证上线原子性，但 commit 划分要保证每组内部不半改。Codex 核出的真实改动面约 30 个文件（收缩 C0 后，从 55+ 降下来）。

| 组 | 必须一起改 |
|---|---|
| 1 | `result.json` 协议、wrapper、detach 启动、provider 读取、状态推导。任一端先换协议，任务会永久停在 running/lost |
| 2 | pgid 身份、stop、session 删除时保留未确认目录、A6 对账扫描器的孤儿回收。只改 stop 或只改删除会制造活孤儿 |
| 3 | history 通知、marker、completion wake、`_output_read` 删除。只改一半会丢通知或重复副作用 |
| 4 | `submit_run`、`_reserve_chat_operation`、`_running_tasks`、stop、超时出队、各调用方取消 settle。只在 orchestrator 加队列不生效 |
| 5 | **队列关闭协议**（C5）与 session 删除 / runtime 释放路径。少一半就会留下永久悬空的 future |
| 6 | 删 `background-store` 与 hook、event bridge、组件、exports |

可独立先落：A0 探针、前端停止按钮切 REST、保留上限与 prune 删除。

commit 顺序：测试地基 → 执行面 → 交付面 → 会话协调 → 前端 → 清理死代码。

### 实施记录：第一个 PR 的实际范围

已落地：第 1、2、3、5、6 组，以及 C6（bridge 按 `chat_run_id` 去重）。覆盖原始 5 个症状中的 1（stop 说假话）、2（读日志吞通知）、3（重启失忆）、4（第二轮 `chat:end` 被丢）。

**未落地：第 4 组，即 C1–C5 的 `submit_run` 队列。** 理由是这一组的原子性要求最强，而它牵动的面比设计时估计的更宽：除 `ChatOrchestrator` 外还要同时改 Engine 外层的 `_reserve_chat_operation`、9 个调用方的取消 settle、以及队列关闭协议。半成品的风险不是"功能少一半"，而是**会把 Agent Board TaskRun 永久卡在 `RUNNING`**（`_agent_board_task_runs.py` 的取消分支在 DB 状态不是 `STOPPING` 时不 settle）——比不做更糟。

因此症状 5（9 个入口各自判断忙碌）仍然存在，留作下一个 PR。执行面与交付面的改动不依赖队列，可独立上线。

实现期间发现的、设计阶段没预料到的事实：

- **`_bg_wrapper.sh` 同时被前台 `docker exec` 复用**，且两条路径契约相反（前台要 stdout 走流 + 控制行 + cancel 标记，后台要重定向到文件 + `result.json`）。已拆成 `_fg_wrapper.sh` 与 `_bg_wrapper.sh` 两个脚本、两个挂载。
- POSIX shell 的 `wait` 拿不到真实信号这一点已实测确认（`sh -c 'exit 143'` 与被 SIGTERM 杀死同为 143），A2 的设计是必需的而非保守。
- `ulimit -f` 的语义与设计假设不符：它限制子进程写的**所有**文件，不只是日志。已从方案中删除，磁盘边界只保留容器级总量预算。

## 十、测试策略

现有 fake provider 的 `stop` 会主动改终态，把真实的状态分裂完全掩盖。**必须先改 fake，否则新测试没有意义。**

| 类别 | 覆盖点 | 标记 |
|---|---|---|
| 状态推导 | 每种文件组合 → 期望状态；终态跨重启不回退；合成终态落盘；`result.json` 半写 | 默认 |
| 终态分类 | `exit 143` vs 被 TERM 杀死；trap 后 `exit 0` 判 succeeded；`log_budget_hit` 优先于 signal 分类 | 默认 |
| 合成终态 | `lost` 落盘后 wrapper 迟到写 `result.json` → 迁移为真实终态；其余终态不迁移 | 默认 |
| 身份校验 | `match`/`mismatch`/`unknown` 三态；`unknown` 不得合成终态；pgid 复用时拒绝 kill；kill 后二次校验；macOS `ps` 实现 | 默认 |
| stop | 正常 / 超时未停 / 已终态重复 stop / stop 与自然成功退出竞争（必须判 succeeded）/ KILL 打死 wrapper 后靠 `stop_request.json` 合成 `cancelled` | 默认 |
| wrapper | trap 只 kill child 不向 `-$$` 转发；子进程忽略 TERM 时不得提前写出 `result.json` | `process` marker |
| 预算 | 容器级总量与并发跨会话统计；准入竞态下的回退；超限错误内容 | 默认 |
| 交付语义 | 读日志不消费通知；两步之间崩溃会重发；启动对账补 marker；重复取用返回空 | 默认 |
| 恢复 | 索引重建：在跑 / 已完成 / wrapper 已死 / 容器不存在 / 目录损坏；runtime 未装配时的 `list` | 默认 |
| 对账扫描器 | 从 SessionIndex 枚举用户（不依赖进程内字典）；有未完成任务的 session 被装配并起 poller；session 已不存在但进程存活 → 校验身份后终止并清目录；非本实例持有的 session 不越界装配 | 默认 |
| 队列 | 后台通知与用户消息竞争；两轮 `chat:end` 都到达；`chat:stop` 不取消 TaskRun/Scheduled；超时原子出队；队列满 | 默认 |
| 队列关闭 | session 删除时**所有** source 的 pending future 都以 `SessionClosed` settle；通知协程被 await 后才释放 runtime；关闭后 `submit_run` 立即失败 | 默认 |
| 删除竞争 | stop 未确认时删 session → 该任务目录原地保留、其余删除；下一轮对账扫到并终止清理；删除结果如实告知 N 个未确认 | 默认 |
| 前端 | Socket 事件触发 refetch；`cancelled`/`lost` 不被压成 `done` | vitest |
| 真实容器 | 容器重启 / host 重启 / 长任务 / A0 探针失败 | `docker` marker |

新增测试默认离线、用 `tmp_path`、适合 `loadfile` 并行；禁止 `sleep` 等状态变化，用有上限的条件轮询或 fake clock。

## 十一、迁移完成后删除的代码

- `BgStreamState` 及 reader thread、`_start_exec_poller`、`_cancelled` 标志
- `SandboxBgTracker._output_read`（作为通知游标的那一半语义）
- `SandboxBgTracker.stop` 里的 `forced["status"] = "failed"`
- `SandboxBgTracker._schedule_prune`
- `_tracker_check_background_liveness` / `_last_known_background_status` 等 provider 兼容层
- `_legacy_status` 三态压缩（前后端都删）
- `_engine_runtime._on_background_task_completed` 里直接 `await self.chat(...)` 的路径
- `bridge.py` 的一次性 `chat_ended` 布尔量
- `web/.../background-store.ts` 及全部 `useBackgroundStore` 引用

## 十二、关键风险

| 风险 | 缓解 |
|---|---|
| 单 PR 约 30 文件 | 净删为主；commit 按第九节切分；PR 描述写清不做什么；测试先行 |
| wrapper 变更影响所有沙盒后台命令 | `docker` marker E2E；Box 源码挂载场景需重建 `cli/dist` 与镜像 |
| 队列语义变化（不再拒绝而是排队） | GIS analysis 等依赖 `session_busy` 返回值的调用方同步调整 |
| `_reserve_chat_operation` 改动牵动 fork/checkpoint | 该互斥的原始目的需先确认；若是保护 checkpoint 一致性，则改为队列内串行而非入口拒绝 |
| kill 的残余 TOCTOU | 双重校验 + wrapper trap 不瞬时消失；pidfd 记为已知改进方向 |
| 单实例队列在多实例部署下不完整 | C0 与零节显式声明为已知边界，不假装解决 |
| 失去实时输出推送 | 后台任务不需要逐字实时；日志面板按需 tail |
| wrapper 的 trap / wait 顺序写错，result.json 写不出或提前写出 | A1 的硬约束逐条配 `process` marker 真实信号测试；这是整个方案最脆弱的 30 行 |
| 队列关闭协议漏掉某个 source | C5 的测试要求「**所有** source 的 pending future 都 settle」，不是只测 user |
| 对账扫描器周期性遍历带来开销 | 只遍历目录、不走 docker exec；仅对"目录存在且无终态文件"的任务才做身份校验；10 分钟一轮 |
| 对账扫描器误杀仍被使用的任务 | 只处理"所属 session 已不存在"的任务，且终止前走 A3 身份校验；`unknown` 三态下不动手 |
