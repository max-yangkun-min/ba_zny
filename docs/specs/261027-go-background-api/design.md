# 设计与边界

代码基线 `05d686cc1`，实现时同步第三项已审查的BSS只读能力。控制文件 HOME/.blade/runtime/{session}/bg_logs 是事实；.runner-background 是通知索引，不作为公开查询唯一来源。可信HOME沿既有session路径解析，文件访问使用已有os.Root边界和task/run_nonce检查。

Go提取共享控制文件解析与公开快照，保留通知扫描独有的就绪/保留策略。公开查询不直接套用CheckBackgroundTask的notified过滤或30分钟通知判定。真result优先于synthesized；start超时推导失败仍先持久化。UNKNOWN不形成终态。

停止先写原有stop_request，再探测Linux进程组task_id/run_nonce；保留启动等待、TERM宽限、KILL与最终确认。超时或不可确认返回既有ok=false/reason/cancelling，不误杀PID复用。BSS操作固定同一subject/node/token/container，仅Lookup不EnsureRunning。

公开三组REST接管Go，同时接通PythonEngineBackgroundMixin的list/detail/stop/stop_all门面，避免任务板清理走另一套协议。Pythonprovider当前仍用的启动逻辑保留。lazy调用复用既有平台REST路由，SDK无需另写实现；路由表生成nginx及ownership样本。

## 验证策略

状态矩阵覆盖notified/无索引、starting/UNKNOWN、真结果纠正synthesized、TERM/KILL/still_running、取消和重启读取，日志覆盖tail0、UTF8/CRLF和大文件窗口，鉴权覆盖跨用户/会话。原Go后台通知回归应继续通过。真实Linux进程组与实际BSS链路分别记录证据，不能把mock当真实运行验收；不做发版/部署或宣称容量提升。

### 基线状态样本

`ba/internal/runner/testdata/background_api_states.json` 的18组结果由基线Python `bg_state.derive_status` 实际运行生成，覆盖未知探测、退出码143、stop/log-budget、已通知可读、持久化推导终态与迟到真结果纠正。后续Go实现按同一输入控制文件对照这些结果；不把通知扫描的30分钟判定混入公开状态。

实现前置已同步第三项提交 `69c32db64`（PR #4003）。本 PR 以浏览器迁移分支为 base，只展示后台任务切片；合入 main 前需先合前置。Go 的 `sandboxcluster.Lookup` 直接复用，避免重复协议定义。

## 内部停止边界

`RunnerPort.background` 使用既有服务鉴权 HTTP transport 直达 Go，不进入历史锁、maintenance 或 Redis 命令队列；模型工具等待 stop 时不会反过来等待自身持有的历史锁。Engine list/detail/stop/stop_all 不构造 Python runtime，也不读取日志。runtime 创建时注入绑定 session/owner 的 callback，BgRegistry 的单停、批停和 owner 停统一委托 Go；启动后 admission 失败补偿、日志预算、runtime drop/close 经过同一边界。Python 保留 provider 创建、预算判定和通知缓存，删除旧停止等待/信号协议。Go 沙盒自治日志预算 monitor 保留，服务不在线时仍可保护磁盘。

群聊删除先删除 index 行的步骤包含 expected_chat_group_id 的归属/CAS，不能提前停止。callback 在 runtime 创建时固定可信 owner；只有 service-key 内部 stop-all + session_teardown 可在 session 行已删除后按可信 owner 解析 HOME。行仍存在时必须核验 owner，公开接口及普通查询/单停仍要求行存在；不接受客户端给出的宿主路径，不新增状态、租约或配置。

每次停止的 BSS 执行懒加载只读 Lookup 后固定 route/subject/token/container；daemon 不可用时沿现有 Exec.Start/Attach 协议执行短探测/信号命令。UNKNOWN 保留取消中状态；取消请求保留 stop_request，不补写假终态。内部停止 transport 不使用30秒总超时，因为启动等待与最终确认可能超过它；HTTP调用取消仍传递到Go/RPC。

通知扫描复用同一状态解析，但保留独立 notified 过滤和30分钟恢复策略；公开查询不使用这些过滤。列表/详情对非终态且已发布pgid的任务做只读身份探测，及时发现没有结果文件的失联包装进程；UNKNOWN保持文件推导状态，MISMATCH先持久化再返回，迟到真结果仍可纠正lost。日志完整行数按流读取，尾部按1MiB窗口读取；详情不会为尾读重复扫描完整日志。Python迁移前的停止协议测试移到Go状态/确认矩阵，Python用注入callback覆盖内部caller与冻结owner，不留下第二套模拟停止实现。
