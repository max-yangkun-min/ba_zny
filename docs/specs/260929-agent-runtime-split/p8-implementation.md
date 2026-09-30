# P8 实施说明（#3159）

## 排空与恢复

SIGTERM 关闭 Serve 的领取和后台完成扫描入口，同时设置就绪失败和排空指标。必须先退出阻塞领取循环，再打开根循环的交接检查，避免旧 runner 自己领取刚投递的 resume。运行 goroutine 使用独立 context，不由 SIGTERM 取消；实例心跳直到会话全部结束才停止。未开始的 pending 领取先重新投递再确认旧条目；退出后注销实例。异常退出的残留领取仍由既有 XPENDING/注册表规则接管。

根循环进入下一 step 前检查排空。当前 LLM、所有工具（含整个子智能体/工作流）完成，终态与等待输入仍自然结束；需要继续时等待已排队的计划评审，不调用 run 结束的 finalize，不额外消费插话。以当前分支 tip 追加交接 `step_end`，投递原 run 的 resume，然后停续租、释放文件锁、删租约。Redis 故障时保留锁和租约，持续重试投递，不设排空期限。投递成功即提交，无额外交接标记。

普通 step_end 表示响应/工具配齐；交接 step_end 补充决策后分支和已完成评审的快照，可能与前一条 step_end 具有相同步骤序号。没有重复消息、工具执行或 step_start。它保存上一 step 序号、当前轮数上限、分支 tip、工作目录、当前系统提示词、已压缩标记、headless 无工具重试次数、末次输出和工具调用摘要。恢复不重置这些会影响后续行为的循环内变量。

resume 先无锁读取 run_start/step_end 并完成冻结输入的查询与解密，再取得锁并核对交接 log_seq；重复和失效领取者接管规则复用 StartClaim。核对通过后沿用已准备的冻结 RunSpec，不再写 run_start，不重复用户输入、ChatStart 或子智能体回答开场。下一 step 从上一 step_index+1 开始，轮数上限沿用 step_end。历史从保存的 branch_tip 装配，Context 继续由 projector 去重。

后台任务挂载路径与 sandbox_address/container_id/daemon_id 通过 server 刷新，其他配置沿用 run_start；LLM 凭据和工具 env 重查，daemon HMAC 在打开执行通道时重新计算。暂时不可用、等锁或旧锁已释放但旧租约尚未删除沿用 PreclaimError 重试；已开始执行的崩溃仍由孤儿检测处理，不自动恢复。

## runtime_env 密文约定

- 内部服务密钥为原始 32 字节。HKDF-SHA256，空 salt，info 为 UTF-8 `blade-agent/runtime-env/v1`，派生 32 字节专用密钥。
- AES-256-GCM，随机 12 字节 nonce；wire 为标准 base64(nonce || ciphertext || 16 字节 tag)。明文为 JSON 字符串键值对象。
- AAD 为紧凑 JSON `[session_id,run_id]` 的 UTF-8，使用 Go encoding/json 字符转义规则；不能跨 session/run 搬用。
- RunRequest.runtime_env 仅包含密文。解密结果只在运行内存保存，交接重加密，不写 run_start/step_end/日志。
- 工具 env 查询带解密后的对象，通过既有内部鉴权 HTTP 通道交给 server；resolver 显式使用该对象替代进程 runtime store，复用原合并顺序、应用 PATH 和 CLI 凭据最终覆盖。生产 Python 调用默认参数仍读原 store；#3157 负责 server 的 StartRun 加密投递接线。

## 验证与范围

Go 测试覆盖流式/工具期间排空、子智能体完成后交接、冻结配置、step/轮数连续、重复投递、活领取者等锁和接管。Python 测试直接构建 Go 加密桥做双向互通，检查 Unicode AAD、跨 session/run 认证失败、不同 worker store 不影响 runtime_env。

真实 Redis/沙盒 daemon、进程 SIGTERM/SIGKILL 和 box a/b 升级证据追加到 `/Users/yangliu35/artifacts/agent-runtime/P8-report.md`。不接生产启动入口，不改 Python 循环；不做崩溃自动续跑、孤儿检测实现（#3158）或 StartRun server 接线（#3157）。

## 返工 1：领取前准备与排空归还

resume 先无锁读取原 run_start 与交接 step_end，恢复冻结输入并获取当前执行绑定、凭据和工具环境，完成解密后才调用 StartClaim。StartClaim 仍在锁内核对 HandoffLogSeq；已续跑/结束的重复投递只确认，死实例的领取仍按第 3 节置为中断。查询失败不拿锁、租约或确认消息，不新增恢复标记。冻结 client_request_id/start_reason 与其他 ChatInput 配置用于所有续跑查询，原消息已在历史中，不再次作为输入提交；branch_tip/CWD 来自 checkpoint。sandbox_address/container_id/daemon_id 和后台挂载路径只在内存刷新。

Serve 排空时把未开始的领取（预领取重试、刚返回的一批、查询完成时已进入排空的领取）原样 SubmitRun，成功后 AckRun 旧条目；Redis 失败时继续重试，实例心跳保留到排空完成。已经开始的 run 仍在配对边界交接。原运行环境只传密文；tool-env 未提供或 null 时沿用旧 resolver 路径，显式空对象保持为空，Go 查询不省略空对象。

验证：交接单测覆盖三类查询失败、冻结输入、执行绑定刷新；排空单测覆盖失败查询后的条目归还。Go/Python 加密互通标为 process，在 local_check 和 CI 跨语言阶段显式执行；box 使用隔离 fixture 复验查询失败的 resume 和未开始领取的排空，不重建原空转部署。真实产品入口与跨功能升级组合仍留给 P9。

## 返工 2：环境缺省与执行通道准备

- 交接只在原请求提供了运行环境时加密并发送 `runtime_env`。未提供时保持字段缺省，让新 runner 的 tool-env 查询继续读取会话 RuntimeEnvStore；显式空映射仍加密传递，不回退到 store。
- 根运行的工具工厂（沙盒拨号、daemon EnsureRunning）在 StartClaim 之前打开，共享 CWDState/PlanMutex 同时提前准备。工厂失败返回 PreclaimError，保留未确认的 resume，不取得文件锁/租约、不写 run_end；已打开的通道在领取失败或排空时由 defer 关闭。手动压缩仍跳过工具通道准备，子循环维持运行阶段原有行为。
- 回归覆盖未提供/空/非空环境交接、两类通道错误后的队列/锁/租约/日志不变以及同 run 后续成功续跑。box 隔离场景在交接完成后停止测试沙盒 daemon，观察失败领取，恢复 daemon 后由同一新 runner 重试完成；原部署不变。
- 不改变生产 Python loop、冻结 RunSpec、崩溃恢复边界、公共接口或环境配置。
