# 对话 Solution 的 Skill 导入

## 边界

客户只维护一个对话 Solution。对话入口创建会话时传 `solution_ref`；任务入口不传该 ID，沿用 BA 原有会话和 Blade Hub 搜索能力。任务可搜索当前用户在 BH 有权访问的全部 Skill，包括发布到对话入口的 Skill。发布者、机构和入口权限仍由客户系统及 BH 管理，BA 不存第二份名单。

对话 Solution 在 `solution.yaml` 顶层和角色 `role.yaml` 中使用现有的 `imported_skills` 列出需要预置的完整 BH Skill ID（`org/slug`），并配置 `skill_tools_enabled: false`。创建会话时，BA 使用创建者凭证从 BH 精确下载这些 Skill 到会话 Skill 目录。会话内可使用已导入的 Skill；运行时 BH Skill 操作由现有开关关闭。Solution 更新只影响新会话，已有会话沿用自己的 Skill 快照。

## 接口与时序

客户照现有 BH 接口创建或更新 Solution。使用态只需调用 BA 现有的 `POST /api/sessions`，请求中传 `solution_ref: {source: "hub", org, name}`。BA 用现有服务凭证取得 Solution，再用该请求认证用户的 Hub 凭证下载 `imported_skills`。凭证不写入会话快照。下载失败时创建会话失败，不回退到 BA 本地同名 Skill。

```mermaid
sequenceDiagram
    participant C as 客户服务
    participant BA as Blade Agent
    participant BH as Blade Hub
    C->>BA: POST /api/sessions（对话 solution_ref）
    BA->>BH: 下载 Solution
    loop 每个 imported_skills ID
        BA->>BH: 使用创建者凭证按完整 ID 下载 Skill
    end
    BA->>BA: 写入会话 Skill 与 Solution 快照
    BA-->>C: session_id
```

任务入口调用同一会话接口，但不传客户的对话 `solution_ref`。此时不增加任何 Skill 下载或搜索限制。

## BA 内部处理

Solution 加载时只校验 `imported_skills` 是完整的 BH `org/slug` ID，不再从 BA 本地 Registry 判断其是否存在。创建会话时，BA 合并 Solution 顶层和当前角色的 ID，按完整 ID 请求 BH；同名简称和本地 Skill 都不能作为下载失败后的回退。仅复制该 ID 对应的 Skill ZIP 内容到会话 Skill 目录，并在返回 `session_id` 前完成快照。

`POST /api/sessions` 使用当前请求的认证用户取得 BH PAT。没有请求上下文的后台创建路径由 Engine 按 `user_id` 读取 Server 已保存的用户 PAT；没有可用凭证就让导入失败。凭证不进入 Solution、会话快照或日志。没有导入 Skill 时不查询 PAT；多角色 Solution 只检查当前角色与顶层清单。

会话创建路径在工作线程下载，避免阻塞 Python 事件循环。既有会话恢复和复制使用保存的 Skill 快照，不重新下载；Solution 编辑器重置测试会话时先准备新快照，成功后再清历史，下载失败保留旧快照。BA 不新增数据库字段、环境变量或公开接口。

## 验证方式

- 使用只有 BH 有、BA 本地没有的 Skill ID 创建会话，检查 `GET /api/sessions/{id}/skills` 与会话目录。
- 模拟 BH 返回无权读取、错误 ID 和带其他 Skill 的 ZIP，确认不会导入错误内容或返回可用会话。
- 验证当前请求凭证和后台已保存 PAT 两条路径；验证无导入的角色不查询凭证。
- 验证旧会话恢复、测试会话下载失败回退，以及异步入口创建时事件循环不承担下载。

## 验收

- Hub 上已有、BA 本地 Registry 没有的完整 Skill ID，可随对话 Solution 导入新会话。
- 用户无 BH 读取权或下载失败时，创建会话失败；本地同名 Skill 不能代替该下载。
- 对话运行时只使用会话已有 Skill；任务仍可按用户在 BH 的权限搜索全部 Skill。
- 修改对话 Solution 后，已有会话继续使用原 Skill 快照，新会话取得新内容。
