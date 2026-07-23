# 技术设计

## 架构概览

停止是平台必须确定性保证的资源生命周期，不依赖模型或工具自行处理。统一链路如下：

```mermaid
sequenceDiagram
    participant UI as Web
    participant Server as Socket Server
    participant Loop as Agent Loop
    participant Sandbox as Sandbox Provider
    participant Proc as Process Group

    UI->>Server: chat:stop
    Server->>Loop: cancel root task
    Server-->>UI: chat:end(interrupted)
    Loop->>Sandbox: CancelledError
    Sandbox->>Proc: SIGTERM
    Sandbox->>Proc: 100ms 后仍存活则 SIGKILL
    Sandbox-->>Loop: execution settled
    Note over Server,Sandbox: 交互终态不等待输出流、历史和观测清理
```

## Docker 前台执行

Docker Engine 没有终止单个 exec 的 API，`container.kill()` 又会停止整个持久沙盒。因此复用现有 BgBash wrapper：

1. Host 为前台执行生成 `.foreground-<uuid>`。
2. 将命令写入已挂载的执行目录。
3. wrapper 使用 `setsid` 创建独立进程组并写入 `pgid`。
4. Docker exec attach 到 wrapper，继续保留现有流式输出。
5. 取消时先写入 `cancel` 标记；wrapper 在写入 PGID 后、执行用户命令前检查该标记，覆盖取消早于启动的竞态。
6. PGID 已产生时，通过第二个短 Docker exec 对负 PGID 发送 `SIGTERM`，100ms 后发送 `SIGKILL`。
7. PGID 尚未产生时，后台继续等待并执行终止；在确认终止前不删除执行目录。
8. 终止进程组后关闭 attach 流；消费线程清理使用短且有界的等待。

该方案不会依赖 Docker host PID namespace，也不会停止同一容器中的 browserd 或后台任务。

## 本机前台执行

Unix 使用 `start_new_session=True` 创建独立进程组。取消或超时时先向进程组发送 `SIGTERM`，短暂宽限后始终向原进程组补发 `SIGKILL`；shell leader 提前退出不代表其后代已经结束。

Windows 保持无窗口执行，并使用进程树终止能力；不能取得进程树能力时至少终止直接子进程。

## Daemon 执行

daemon 协议增加 `execution_id` 与 `cancel_execution`：

- daemon 保存 `execution_id -> running process`；
- Unix 子进程设置独立进程组；
- cancel RPC 对对应进程组执行 TERM/KILL，且不以 shell leader 退出作为整个进程组结束的依据；
- 容器 Unix socket 使用独立控制连接发送取消；
- 远程 daemon WebSocket 并发处理请求，保证长命令运行时仍能接收取消。

## 事件与清理

`chat:stop` 先取消根任务，再产生 `chat:end(interrupted)`。最终原始事件仍先于 `chat:end` 发送，避免流式/历史结果不一致。Docker 阻塞流消费线程只做后台资源回收，不再以五秒等待阻塞取消路径。根任务进入 cancelling 或 finalizing 状态后，重复 stop 只返回当前 `stopping` 状态，不再次注入取消，避免打断首次取消或正常轮次的资源清理。会话的 busy 记录保留到标题、记忆和 runtime 释放等 finalizer 全部结束，并通过最外层 `finally` 清除，防止下一轮与上一轮清理交叠。

## 测试策略

- Docker 单元测试：取消 async exec 后断言发送进程组 TERM/KILL，且临时目录被清理。
- 本机进程测试：启动会持续写文件的父子进程，取消后断言写入停止。
- Go daemon 测试：执行长命令、调用 `cancel_execution`，断言进程组退出。
- Socket/Bridge 回归：保持最终 raw batch 在 `chat:end` 之前。
- 运行 Python、Go、Web 的相关 lint、类型检查和测试。

## 安全考虑

- execution ID 只允许平台生成的固定格式。
- PGID 从平台独占目录读取，不接受用户命令直接指定。
- 取消命令以 argv 传递，不拼接用户输入。
- 不使用 Docker inspect 返回的 host PID，避免 PID namespace、PID 重用和越权信号风险。
