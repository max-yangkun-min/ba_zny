# SDK 接入

所有调用使用同一个用户身份。无需传服务器绝对路径，也无需单独创建 Workspace。

## TypeScript

```ts
const group = await client.chatGroups.create({ name: "季度分析" })
// group.workspace_path: /root/Groups/<group.id>
const analyst = await client.sessions.createSessionWithRequest({
  intent: "整理数据",
  runtime_type: "sandbox",
  chat_group_id: group.id,
})
const writer = await client.sessions.createSessionWithRequest({
  intent: "编写报告",
  runtime_type: "sandbox",
  chat_group_id: group.id,
})

// 各 session 仍独立选择插件；同一插件的用户配置不因分组而变化。
await client.sessions.setSessionPluginActivation(analyst.session_id, "your-data-plugin", true)
await client.sessions.setSessionPluginActivation(writer.session_id, "your-report-plugin", true)

// 空闲时移入其他分组，立即切换目录，不搬文件。运行中返回 409。
const other = await client.chatGroups.create({ name: "下季度" })
const moved = await client.sessions.updateSession(writer.session_id, { chat_group_id: other.id })
console.log(moved.workspace_path)
// 移出分组，切回该 session 的独立目录，同样不搬文件。
await client.sessions.updateSession(writer.session_id, { chat_group_id: null })

// 默认保留文件；显式 true 会删除共享目录，影响所有使用它的会话。
await client.chatGroups.delete(group.id, { deleteWorkspace: false })
```

在线 session 的 `sessionUpdated` 事件包含 `chatGroupId`、`workspacePath`；`workspaceChanged` 通知文件视图重新读取。断线后以 session REST 详情为准。

## Python

```python
group = await client.create_chat_group("季度分析")
analyst = await client.create_session("整理数据", runtime_type="sandbox", chat_group_id=group["id"])
writer = await client.create_session("编写报告", runtime_type="sandbox", chat_group_id=group["id"])
print(analyst.workspace_path, writer.workspace_path)
await client.move_session_to_group(writer.id, None)
await client.delete_chat_group(group["id"], delete_workspace=False)
```

## 行为边界

- 允许同目录并行执行，不提供文件锁、事务或冲突合并。
- 分组名称可改，目录路径不变；各用户的 Home 相互隔离。
- 删除 session 默认只删会话及运行状态，保留工作文件；`delete_workspace=true` 才删除文件。
- 历史 session 不批量迁移。分组移动仅影响后续工作位置，历史中引用的旧文件仍留在原目录。
- 不支持 daemon/native 会话加入共享分组。
