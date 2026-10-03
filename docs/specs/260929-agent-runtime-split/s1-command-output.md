# S1 命令输出上限

旧 Python 命令执行结果保留 stdout/stderr 的前 100 KiB，超出后仍消费输出直到命令结束。S1 在执行适配器统一恢复这个边界，Bash、内部命令、hook 和 BgBash 启动请求共用，避免各工具分别维护缓冲政策。

- sandbox 与 desktop 的既有 `execute_command` 请求显式传 `max_output_bytes=102400`。执行端已有 bounded writer，达到上限后仍排空进程管道，不因输出上限取消命令。
- runner 另行限制流式 callback 的累计字节，以及终态 `output` 的保留长度。旧端或异常端忽略请求上限时，也不能让工具的 Builder 持续增长；超限标记合并到 `truncated`。TCP 仍读取完整 frame 和最终结果，原退出码、超时、取消确认与结果未知分类继续有效。
- 非空终态输出仍优先于流式聚合，不把两者重复拼接。截断终态字符串会复制前缀，避免持有整个超大响应的底层存储。单帧继续受原 TCP frame 大小限制。
- BgBash 的启动输出走相同边界；真实后台日志仍写 `combined.log`，使用已有后台日志预算和有界尾部预览，不把后台任务文件或日志读取改成前台输出缓冲。

验证：真实 loopback TCP 测试使用忽略请求上限的对端，覆盖累计流、超大终帧、恰好上限、终帧优先、超限后的取消和同连接下一次请求。实际 daemon TCP 测试执行产生 4 MiB stdout/stderr 的命令，验证仅发送 100 KiB、仍写完成标记并返回 exit 7；持续输出越过上限后取消，确认进程已退出与同连接仍可使用。Bash/BgBash/hook/内部命令共用适配器回归，以及 execution/tools 全包 race 通过。
