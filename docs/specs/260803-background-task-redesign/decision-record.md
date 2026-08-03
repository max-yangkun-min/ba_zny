# 决策记录：外部参考与被否决的方案

本文记录 `design.md` 各项结论的来源与被否决的备选方案，不参与实现和验收。

## 一、外部参考

三个实现独立调研（均已 clone 到本地），结论高度一致。

### Daytona daemon（`~/GitHub/daytona/apps/daemon/pkg/session/`）

后台命令的真相完全落在沙盒内文件：`output.log` + `exit_code` + `cmd.sh`。daemon 不持有任何 stream，`GetSessionCommand` 的逻辑就是「内存有终态就返回，否则去读 `exit_code` 文件」。异步命令立即返回 command_id，之后所有查询都是纯文件读。

→ 直接支撑 design.md 的「文件即真相」与 A1 的 `exec_start(detach=True)`。

### Claude Code（`~/GitHub/claude-code-src/src/tasks/`）

后台 bash 统一进 Task 框架，与子智能体、workflow、monitor 共用：

```
TaskStateBase = { id, type, status, description, startTime, endTime,
                  outputFile, outputOffset, notified }
TaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'killed'
```

- `notified` 是 task 自身的原子标志位，`enqueueShellNotification` 用 check-and-set 保证只通知一次
- 输出写磁盘，通知只带 `<output_file>` 路径 + 摘要
- `outputOffset`（增量游标）与 `notified`（交付状态）**完全独立**
- 所有通知走同一个带优先级的命令队列（`now > next > later`），单消费者按序处理
- `agentId` 记录任务归属，agent 退出时杀掉孤儿 bash

→ 支撑 B4 的三游标分离、B2 的有界通知、A9 的归属清理、C 的单消费者队列。

**未采纳的部分**：`startStallWatchdog` 用 `(y/n)` / `[y/n]` / `Press (any key|Enter)` 等正则猜测命令是否卡在交互提示上。这是把语义判断硬编码进后端，与本项目 Agent-native 原则冲突。design.md 只提供「输出已 N 秒没增长」这个事实，判断交给智能体。

### OpenAI Codex（`~/GitHub/codex/codex-rs/core/src/unified_exec/`）

`ProcessState` 极简（`has_exited` / `exit_code` / `failure_message`），一个 `UnifiedExecProcessManager` 管全部生命周期。

社区提案 [issue #32188](https://github.com/openai/codex/issues/32188)：`exec_command(on_exit: "wake" | "none")` —— 进程退出后不做推理地等待，然后投递一条有界的完成通知并启动续 turn，且显式要求「已被观察到的完成不得重复通知」。

→ 支撑 B1 的至少一次投递与幂等要求。blade-agent 是服务端产品、用户未必在看，所以自动唤醒是产品需求而非可选项，不需要 `on_exit` 开关。

### 共同结论

真相是一份，落在最靠近执行的那层；host 只做投影；「已通知」是任务自身属性，与「谁读过日志」无关；通知走队列而非直接触发执行。

## 二、被否决的备选方案

| 备选 | 否决理由 |
|---|---|
| 保留 docker exec stream 作实时输出 | 与文件真相并存就是两份真相；Docker read timeout 断流是现有 P0 的直接来源 |
| 后台任务状态入库（SQLite / PG） | 沙盒本来就在写文件，入库等于制造第二份真相；且任务是 session 作用域，工作区已是持久化单元 |
| 终态用 CAS 原语，host 和 wrapper 都写 `result.json` | 需要处理并发 status 查询、对账、探测失败等一堆情况。改用两个互不相干的文件名（`result.json` / `result.synthesized.json`）+ 固定读取优先级，竞态从根上消失 |
| 用 `128 + signal` 反推终止信号 | POSIX shell 的 `wait` 只给 `128+N`，`sh -c 'exit 143'` 与被 SIGTERM 杀死完全同值，已实测。改为记录平台自己知道的事实（`stop_request.reason` + `signal_forwarded` + `log_budget_hit`） |
| 靠 1 秒轮询文件大小限制日志 | 两次轮询之间一条 `yes >` 能写几个 G |
| 用 wrapper 内 `ulimit -f` 做单任务日志硬限 | 内核语义是限制该进程写的**所有**文件，不只是日志；正常产出大构建产物的任务会被 SIGXFSZ 打死。最终只保留容器级总量预算 |
| wrapper 只做 setsid + 写 pgid，校验 wrapper pid 但 kill 用户 pgid | 校验对象与击杀对象不是同一个身份；wrapper 被 OOM 杀掉时留下平台明确拒绝管理的活孤儿。改为 wrapper 自己当进程组组长 |
| `chat:stop` 清空整个队列 | 会取消 Agent Board TaskRun 的 future，而其取消分支在 DB 状态不是 `STOPPING` 时不 settle，导致看板任务永久卡 `RUNNING`。改为只取消 `source == user` |
| 新增 `session:run_state` 独立事件 | 需要打通 Bridge + schema + proxy + REST + 前端五层。改为在已有 `chat:start` / `chat:end` 里带 `queued_count` |
| 后台任务加持久整数 `revision` 供前端比较 | 服务端是唯一真相，Socket 事件直接 `invalidateQueries` 触发 refetch 即可，不存在乱序覆盖 |
| 多个任务完成时合并成一条通知 | 一条 history 对多个 marker，崩溃时部分提交，无法实现按任务幂等。改为一任务一通知 |
| 检测 `DOCKER_HOST` 是否指向远程 | unix socket 转发看起来也是本地，检测不可靠。改为 canary 探针 |
| `pidfd_open` + `pidfd_send_signal` 彻底消除 kill 的 TOCTOU | 方向正确，但需要容器内跑能调 pidfd 的程序。记为已知改进方向，不在本 PR |

## 三、评审过程

三轮对抗性评审（Claude Opus 5 出方案，Codex 评审），每轮的 P0 与处置：

**第 1 轮** — 终态不能从「取消请求存在」推导；PGID 复用（持久容器按用户共享）；`agent_notified_at` 放内存与重启恢复冲突；`SessionRunQueue` 的公开 API 自相矛盾。全部采纳。

**第 2 轮** — shell `wait` 拿不到真实 signal，A2 分类表不可实现；身份校验对象与击杀对象不一致；tombstone 丢了身份字段且会被 session 删除连带删掉；`chat:stop` 清空队列会把 TaskRun 卡在 `RUNNING`；日志预算靠轮询挡不住；`_reserve_chat_operation` 在队列之前就抛 already running；跨实例需要新增内部 chat RPC。前六条采纳，第七条经用户拍板将 C 收缩到单实例。

**第 3 轮** — 队列项带 `source` 后，非 user 项在 session 删除时无人 settle（唯一硬阻塞）；缺终态原子提交原语与身份探测三态；启动对账不能依赖进程内空字典；`terminal_revision` 未定义；第一节承诺画得过满。全部采纳，见 design.md 的 C5、A3、A4、A6、B2 与第一节。
