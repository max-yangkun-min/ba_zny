# 沙盒 daemon TCP 执行协议（P3）

## 边界

此通道供独立 runner 直连单个沙盒里的 daemon。只有显式传入 TCP 监听地址与该沙盒专属令牌时才开启；现有 Unix socket 协议和 Docker exec 路径不变。沙盒创建时生成令牌、以环境变量交给 daemon 和 runner、发布端口，是切换版本的接线工作；本 PR 不改容器创建。令牌不写入文件或响应。TCP 端口只能发布到内部网络，不能对公网开放。

## 帧与请求

请求是逐行 JSON；每行一条，最大 1 MiB。响应是现有的 4 字节大端长度 + JSON 帧。所有 TCP 请求都带 `id`（在途请求间唯一、非空）和 `token`，其余字段沿用 Unix socket 的 `method`、`params`。daemon 对每条请求做常量时间令牌比较，认证失败返回该 `id` 对应的 `unauthorized` 错误，不执行方法。重复的在途 `id` 返回 `duplicate_id`。一个连接可同时发多个请求；响应按完成顺序交错，调用方按 `id` 分派。断线不接回调用，runner 按未确认结果中断 run。

```json
{"id":"call-1","token":"<sandbox token>","method":"read_file","params":{"path":"notes.txt"}}
```

普通结果帧：`{"id":"call-1","type":"result","ok":true,"result":{...}}`；失败仍用 `ok:false`、`code`、`error`。TCP 上 `session_runtime_fence` 与现有方法参数语义不变。

## 命令、流式与取消

调用方先用现有 `prepare_execution` 准备唯一 `execution_id`，再调用 `execute_command`。命令 stdout/stderr 以原有合并顺序通过零个或多个 `{"id":"call-2","type":"output","data_base64":"..."}` 帧输出；字节用 base64 保真，避免多字节文本在任意分块处损坏。正常完成时末尾有一条 `type:"result"`，包含 `exit_code`、`timed_out`、`truncated`，`output` 为空串（内容已在流中发送）。非命令方法只返回一条 result。

取消用新的 TCP 请求 ID，方法仍为 `cancel_execution`，参数为命令的 `execution_id`。它终止该命令的整个进程组，并等子进程退出后才返回 `{"stopped":true}`。若未找到已准备或运行的命令，返回 `{"stopped":false}`；不能把它当成停止确认。停止失败或连接断开也不是确认，runner 必须中断当前 run。每次 TCP 写入最多等待 30 秒；写失败或连接断开时，daemon 关闭该连接并终止其所有在途执行。正常超时与取消会让原命令请求随后返回其终态 result。取消确认不保证任何外部副作用可回滚。

## 非目标

不保存调用 ID、结果或连接状态；不做断线接回、世代号或长期协议协商。runner 升级在配对边界交接；runner 崩溃后 run 中断。

## 用户电脑 daemon 转发

`POST /internal/daemon/call` 是独立 runner 调用 server 的内部接口。请求带现有用户身份 Bearer 凭据，正文为 `daemon_id`、`method`、`params`、`timeout`；server 以认证结果校验设备所属用户，再调用现有 `DaemonRegistry.send_request`，由它转发到持有 `/ws/daemon` 连接的 worker。只允许 daemon 会话需要的命令、文件、工作区、终端和 `session_runtime_fence` 方法，不暴露升级与 native 控制。返回 `{"result": <原 daemon RPC 应答>}`，不保存调用状态。设备离线或 daemon RPC 超时均由 `DaemonRegistry.send_request` 报 `DaemonDisconnected`，接口返回 409；worker 暂不可达返回 503。跨 worker HTTP 转发自身超时会报 `DaemonForwardTimeout`，接口返回 504。server 停机时 runner 收到连接错误，直接作为工具结果处理；在途调用不接回。

nginx 已对外部 `/internal/` 返回 404。runner 获取和携带用户凭据的接线属于后续 runner 任务；本接口本身不接受未认证的跨用户调用。
