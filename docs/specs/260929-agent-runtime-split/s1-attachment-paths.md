# S1 附件标记路径边界

外部输入里的 `[附件: ...]` 不是显式文件读取工具授权。标记只能使用运行工作目录下的相对路径。

验证放在 `Dispatcher.ReadInputAttachment`：这里持有已冻结的 PathNamespace 和实际工作目录，能在 Linux runner 上判断 Windows daemon 的路径语义。验证先于 `$HOME` 展开和执行适配器读取；不改变正常 Read 工具处理绝对路径的能力。

覆盖盘符绝对/盘符相对、UNC/设备/根相对路径、反斜杠父目录及 `$HOME` 展开。Windows 正常斜杠与反斜杠相对路径仍可用；POSIX 的反斜杠文件名不被当作 Windows 分隔符。

回归经 PrepareInputAttachments → 实际 Dispatcher → 记录读取的执行适配器，断言危险标记零读取且保留原文本。正常相对路径、已有图片处理及会话附件测试一并验证。此补丁不声称提供新的符号链接隔离机制，执行环境原有文件访问边界仍适用。
