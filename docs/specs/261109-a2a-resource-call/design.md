# 在 BA 中调用 BH 的 A2A 智能体

用户在对话中指定已登记的 A2A 智能体。内置 `call-a2a-agent` Skill 用 `blade resource list` 找到资源，再用 `blade resource invoke <id> --message <text>` 发起一次调用。「资源调度入口」保留默认目录隐藏规则，显式加载时也会引导到该 Skill。

## 接口和权限

- CLI 通过现有 BA Registry 代理发送 `POST /api/registry/resources/{id}/a2a/message`，请求体为 `{"message":"…"}`。代理以当前用户身份转发至 BH 的同名资源操作。
- BH 确认资源类型为 `agent/a2a`，复用资源可见性与 A2A 所有者校验。由 BH 读取 Agent Card、使用保存的凭证并等待结果。BA 和沙盒只拿资源 ID、调用状态和文本回复。
- 一次调用发送一条文本消息，BH 最多等待 25 秒，返回 `ok`、`level`、`message`、`reply` 和 `latency_ms`。到时停止等待，远端任务可能仍在运行。Skill 根据状态回报用户，避免超时或取消后重复派单。
- 业务调用沿用 A2A 0.3 / 1.0 JSON-RPC 客户端。连接测试记录仅由 BH 测试入口更新。Dify 和其他资源仍走原路径。

## 验收

聊天通过原有 Skill 与 Bash 工具执行，聊天 API、流式事件、持久历史和 SDK 的数据形状保持原有契约。使用已在 BH 登记的真实 Pi 智能体，从 BA 对话派一个文本任务，核对沙盒工具回传和最终回复。另查非 A2A 资源、非所有者拒绝路径及业务调用对测试状态的影响。

本地验证通过。BA 在对话中读取 `call-a2a-agent`、列出资源并在 BSS 沙盒执行 `blade resource invoke`。Pi 的 A2A 接单记录与 BA 工具结果对应，Pi 工作目录的验收文件内容与最终回复一致，刷新对话后仍可见。联调使用本地测试身份和真实 BA runner、BSS、BH、Pi，线上身份链路未覆盖。
