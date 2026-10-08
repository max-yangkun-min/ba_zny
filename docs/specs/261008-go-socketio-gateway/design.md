# Go Socket.IO 连接与 Python 业务桥

## 所有权

| 资源 | 拥有者与实现 |
| --- | --- |
| Engine.IO/Socket.IO、房间、实际参与者 | Go socketiogateway；锁定 so2liu/socket.io 2466744dab05 的五个 v3 模块 |
| 连接身份 | Go localAuthChain 验证一次；内部 HTTP 可信身份传给 Python，凭据只在内存与鉴权 HTTP 中使用 |
| sid 业务状态 | 握手选择现有 Python worker；连接、ASR、待办和订阅保留在该 worker |
| 会话 owner | 现有 session_service_routes 定向 HTTP；同 sid 业务上下文初始化，不创建每会话进程或内部 Socket.IO 客户端 |
| 出站通知 | 独立 Redis Stream，所有 Go 各自读取；Go 只发本地成员。Python 不再运行 Engine.IO |
| 权威数据 | 原 DB、runner JSONL 与 REST；P1 保留 Python runner 日志订阅，P2/P3 另行迁移 |

## 桥协议

入站是 sid/event/args/request_id/剩余预算，附件递归独立标识编码。ACK 返回参数数组；None、tuple、单参数按原协议处理。短音频在有序 listener 中等待交付；长业务先登记任务并让 handler 开始，随后独立等待结果，停止不被长 listener 阻塞。内部入口复用 runner service key，公开路由阻断保持。所有控制与查询走出站桥请求/回执，只有 Go 返回实际执行结果后 Python 才继续。房间成员 DB 是权限事实，Python 先软删成员再发送全网关踢人命令并等执行回执。Go 对 `chat-room:` 的 join 和定向房间输出读取当前有效的人工成员；查询失败不给内容，并让受影响观看连接恢复。普通 sid/user/runner 输出不查成员表。每条私有房间广播每 Go 一次查询，预算 2 秒，无权限缓存或新状态机；业务增删仍留 Python。这同时覆盖踢人命令暂时不可用、已经排队的 join 和旧房间缓存。撤权后的失败提示明确“成员已移除，连接正在恢复”，不撤销已经生效的权限变更。参与者查询仍返回 Go 事实，在线失败不返回不完整列表。

跨来源连接保留原 AsyncServer 的开放 Origin 配置，带凭据时反射具体 Origin。握手的 `SelectCredential` 继续按 Origin/Host 剥离应用来源的环境 Cookie，只允许显式 token；没有重复增加 cookie guard。

服务端 callback 的 correlation 回到原 Python worker，只有浏览器实际 ACK 才完成。

## CLI 消费

CLI 与两 SDK 一样读取 `turn:events` 中的 durable `log:record` 控制事件。发送使用现有 ACK 取得本轮 `chat_run_id`，等待只接受该轮控制，避免历史结束误判新回答完成。不改变 runner 发布格式，不重复发一套业务事件。控制队列满时沿已有错误触发 REST 补查，避免历史挤满队列后阻塞读取发送回执。

## 恢复

出站 Lua 原子读取独立 tail、XADD(prev,record)、更新 tail。每 Go 使用阻塞读取作唤醒，再原子快照 XRANGE/tail 校验整批 prev 链。第一条 prev 不匹配或空流 tail 已推进即断档；不按 Redis ID 数字猜缺口。断档跳快照高水位，丢弃残批并关闭本实例传输 `Conn().Close(true)`；不用会关闭 SDK 自动重连的 Socket.IO Disconnect。

租约只登记 sid/user/Go 实例/业务 worker，不保存凭据。Go 定时续租并检测所有挂接业务 worker generation/missing sid；Python 周期清理失效观看 sid，包括 owner 挂接。worker 恢复可初始化时关闭旧传输，SDK 使用既有重连订阅和详情/历史 GET。断观看不取消 runner。普通通知按各资源原刷新路径恢复，ASR 需重新开始录音。ACK 丢失表示执行结果不确定，发送、插件调用和文件写入不重放。

## 边界与默认预算

namespace 仅 `/`，未知 namespace 明确拒绝。Stream 有界保留，控制回执与服务端 ACK 有超时清理。认证预算复用现有 2 秒，业务 send/queue/subscribe 分别沿用 30/10/5 秒；连接租约和任务上限用代码默认，无新增环境变量或版本门。多 Go polling 部署需 nginx sticky，当前单 Go 网关按原拓扑运行。

## 升级与回滚

Go 停止接新业务后等待已接纳任务，关闭连接；Python 计划停止同样先排空桥任务再释放观看登记。强停仍可能中断 prepare/插件等在途操作，客户端补查权威状态，不重发副作用。回滚必须恢复旧 server 镜像及旧 nginx/开发路由，不能只把新镜像 nginx 指回 Python。DB/JSONL/runner Stream 不变。

Plugin Host 继续按期望清单恢复；插件升级/配置变更只影响该插件，排空后停旧再起新。Host 不可用不阻断普通聊天和沙盒。本项不改插件 schema、凭据和进程生命周期。

## 验证

定向 Go 包测试、Python 桥/owner/房间/ASR 测试、lint；隔离 Redis 真实协议与恢复测试。box 真实部署验收记录放 acceptance.md。Python 热路径只增加异步 HTTP/Redis，不做同步 IO；12 秒模型回答进行时停止 ACK 实测 21ms，证明该验证场景中长回答未挡住停止；未测容量或事件循环延迟，统一留父项。

本 PR 不做 Go runner 原生推送/增量投影、容量压测、自动扩缩容、更多 namespace、生产部署、tag/release。
