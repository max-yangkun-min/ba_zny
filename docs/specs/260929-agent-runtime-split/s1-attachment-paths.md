# S1 附件标记路径边界

外部输入里的 `[附件: ...]` 不是显式文件读取工具授权。标记只能使用运行工作目录下的相对路径。

验证放在 `Dispatcher.ReadInputAttachment`：这里持有已冻结的 PathNamespace 和实际工作目录，能在 Linux runner 上判断 Windows daemon 的路径语义。验证先于 `$HOME` 展开和执行适配器读取；不改变正常 Read 工具处理绝对路径的能力。

覆盖盘符绝对/盘符相对、UNC/设备/根相对路径、反斜杠父目录及 `$HOME` 展开。Windows 正常斜杠与反斜杠相对路径仍可用；POSIX 的反斜杠文件名不被当作 Windows 分隔符。

回归经 PrepareInputAttachments → 实际 Dispatcher → 记录读取的执行适配器，断言危险标记零读取且保留原文本。正常相对路径、已有图片处理及会话附件测试一并验证。此补丁不声称提供新的符号链接隔离机制，执行环境原有文件访问边界仍适用。

## 符号链接目标

后续补齐了旧 Python `resolve()` 后必须仍位于 session root 下的约束。附件走执行适配器的 `ReadWorkspaceFile`，复用既有 `read_file` RPC 的 `root` 和 `agent_access=false`，由实际文件所在端解析符号链接并校验 canonical target；显式 Read 工具仍走原来的 agent access。root 由 RunSpec.WorkspaceRoot 初始化，缺省用初始 cwd；普通 Bash cd、临时 cwd 或 cwd 刷新不能放宽它。

实际 sandbox TCP 回归证明：同一外部链接在显式工具读取下可读，在附件的 confined 请求下被拒绝，目录链接同样拒绝，指向根内文件的链接可读。desktop proxy 的 Windows 路径请求也保留 root 和 agent_access=false。不引入新 RPC 或 runner 侧假定远端文件系统的本地 realpath。

## 永久切换 workspace

`workspace:CD` 沿用旧领域语义：永久选择整个独立会话的 workspace，影响后续文件树、预览、计划和附件；它不是 Bash 内的临时 cd。已有 `commitToolRecords` 先追加 durable workspace_change，再要求 server 的 `CommitWorkspaceChange` 明确返回 `ok=true`，之后才原子更新同一共享 CWDState 的 cwd/root。工具失败、hook 拒绝、HTTP 异常以及 false/缺失确认都不会提前改变 root；未确认结果使用既有失败终态和提示。

所有 Dispatcher 读取同一 workspace root，覆盖附件 confined read、文件 changed_paths 和 PLAN.yaml；Python Context 的既有查询继续从已提交 session workspace 获取目录。StepBoundary 同时快照 cwd/root，handoff 后恢复已确认根；旧记录缺 root 时沿 frozen RunSpec，不能从临时 cwd 推导新根。真实 Engine→HTTP 提交矩阵与 Engine→Redis handoff→新 Engine 回归覆盖确认顺序、拒绝、不扩大临时目录以及同一 run 根不倒退。

Go 的准备记录带 `requires_confirmation=true`，它是 server 校验请求的持久输入，不投影成 UI 已切换。只有明确确认之后，成功 tool result 才携带同一记录的 `workspace_change` 和原 entry_id；live R5 与历史重载统一从这个结果派生既有 `workspace:changed`，失败结果不会发布切换。旧/native 无标记的已提交 workspace_change 保留原语义。实际 RunnerLogReader 回归在 HTTP 确认回调内读到准备记录时断言零切换，成功后 live/reload 各一次，拒绝或未确认后始终为零。
