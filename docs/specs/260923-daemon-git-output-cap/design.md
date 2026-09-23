# daemon Git 输出预算

## 问题

看板 Git 历史读取在服务端限制 10 MB，但 daemon 的 `execute_command` 先用无界 Buffer 收集完整输出，再经 WebSocket 返回。大仓库可以在服务端拒绝前占用 daemon 和服务端内存。

## 方案

`execute_command` 增加可选 `max_output_bytes`。设置正数时，daemon 最多保留该字节数的 stdout/stderr，继续排空后续输出以免子进程阻塞，并在结果中返回 `truncated`。未设置时维持现有执行语义。

仅看板 Git 只读 runner 传入 10 MB 预算；收到 `truncated` 立即返回现有 413 文案。旧 daemon 不认识这个可选参数时仍会返回完整输出，服务端保留事后大小检查。提交等写操作不传预算，避免改变其命令错误反馈。

## 验证

Go 单元测试执行超预算命令，确认 daemon 返回截断后的输出和标志；Python 用例确认看板只读 runner 传入预算且截断结果变为 413。相关 Go/Python 测试与静态检查通过。
