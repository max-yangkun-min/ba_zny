---
blade_builtin: true
name: call-a2a-agent
description: 当用户要求调用 BH 中已经配置好的 A2A 智能体或把一项任务交给它时，查找对应资源、发送文本任务并把实际回复带回当前对话。
---

先用 `blade resource list --type agent --subtype a2a --json` 找到用户指定的资源 ID。名称有歧义时请用户确认。

```bash
blade resource invoke 12 --message '请校对这句通知：会议将于周三上午十点召开。' --json
```

将示例 ID 和消息换成目标资源和用户交代的任务。BH 会使用保存的连接配置和凭证。消息仅包含完成任务所需的信息。

读取 `ok`、`message` 和 `reply`，把实际结果带回当前对话。遇到需要补充输入、失败或超时，说明当前状态。超时后远端可能仍在执行，避免自动重复派单。
