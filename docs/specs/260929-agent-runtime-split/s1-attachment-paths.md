# S1 附件标记路径边界

外部输入里的 `[附件: ...]` 不是显式文件读取工具授权。标记只能使用运行工作目录下的相对路径。

验证放在 `Dispatcher.ReadInputAttachment`：这里持有已冻结的 PathNamespace 和实际工作目录，能在 Linux runner 上判断 Windows daemon 的路径语义。验证先于 `$HOME` 展开和执行适配器读取；不改变正常 Read 工具处理绝对路径的能力。

覆盖盘符绝对/盘符相对、UNC/设备/根相对路径、反斜杠父目录及 `$HOME` 展开。Windows 正常斜杠与反斜杠相对路径仍可用；POSIX 的反斜杠文件名不被当作 Windows 分隔符。

回归经 PrepareInputAttachments → 实际 Dispatcher → 记录读取的执行适配器，断言危险标记零读取且保留原文本。正常相对路径、已有图片处理及会话附件测试一并验证。此补丁不声称提供新的符号链接隔离机制，执行环境原有文件访问边界仍适用。

## 符号链接目标

后续补齐了旧 Python `resolve()` 后必须仍位于 session root 下的约束。附件走执行适配器的 `ReadWorkspaceFile`，复用既有 `read_file` RPC 的 `root` 和 `agent_access=false`，由实际文件所在端解析符号链接并校验 canonical target；显式 Read 工具仍走原来的 agent access。固定 root 使用 RunSpec.WorkspaceRoot，不能因 Bash cd 改变而放宽；缺省才用运行工作目录。

实际 sandbox TCP 回归证明：同一外部链接在显式工具读取下可读，在附件的 confined 请求下被拒绝，目录链接同样拒绝，指向根内文件的链接可读。desktop proxy 的 Windows 路径请求也保留 root 和 agent_access=false。不引入新 RPC 或 runner 侧假定远端文件系统的本地 realpath。
