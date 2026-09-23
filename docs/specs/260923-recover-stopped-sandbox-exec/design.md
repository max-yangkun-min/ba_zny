# 外部停止持久沙盒后的执行恢复

## 问题

容器被外部停止后，provider 的两秒健康缓存仍可把它判成 running。下一条命令拿到旧容器，在 Docker exec create 阶段被拒绝，用户会看到一次失败；缓存过期后重试才能恢复。

## 方案

- 只在 Docker 对 exec create 明确返回 409 且说明容器未运行时，识别为“命令尚未启动”。异步 Unix socket 路径和 SDK 回退路径使用同一识别结果。
- 此时清除该容器的健康缓存，重新走既有 `_ensure_container`，再执行一次。正常热路径不增加 reload；最多恢复一次。
- daemon 路径只在 `prepare_execution` 未获确认、用户命令尚未派发时清理健康缓存和 daemon client，再转入 Docker exec。`execute_command` 已派发后的故障仍直接返回，不重放命令。
- exec start 的连接错误或状态不确定继续报错，不重放命令。容器仍在运行时，不因这个恢复路径重启容器及其 MCP。

## 验证

- 单元用例验证 create 被拒绝后清缓存并重新 ensure，且不先走 SDK 回退；现有“start 状态不确定时不重试”用例仍通过。
- 本地真实 Docker：运行一次命令、外部停止容器、注入未过期的健康缓存，下一次命令自动恢复且只返回一次成功结果。
- daemon 的 prepare 连接失败会标记为未派发；执行入口清理旧缓存后恢复。已派发命令失败仍不会回退重放。
