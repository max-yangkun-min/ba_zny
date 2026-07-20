# 技术设计

## 1. 架构概览

本方案采用本地 bare Git 仓库作为代码事实源，Agent Board 作为任务和评审对话事实源。智能体是可信但可能犯错的协作者，直接通过 `file://` 使用标准 Git；平台仅确定性保证租户隔离、交付 revision 冻结、持久合并请求、并发不覆盖、关闭可恢复和 main 物化。

```mermaid
flowchart LR
    UI[Factory V3 / Agent Board]
    MAIN[主智能体 session clone]
    TASK[看板智能体 session clone]
    BOARD[(Agent Board\n任务与事件)]
    REPO[(本地 bare repo\n代码与 refs)]
    SPOOL[持久化物化 spool]
    PROJECT[项目展示目录\nmain clone]

    UI --> BOARD
    BOARD --> TASK
    TASK <-->|平台准备工作树 / push task/id| REPO
    UI -->|merge_requested event| BOARD
    BOARD --> MAIN
    MAIN <-->|file fetch/push main| REPO
    REPO -->|post-receive marker| SPOOL
    SPOOL -->|worker retry| PROJECT
    UI -->|task + Git projection| REPO
```

不引入 Gitea、Git Appraise、Git Gateway、HTTP/SSH Git 服务、Git token、session capability 或独立 PR 表。

## 2. 威胁模型与平台不变量

### 2.1 可信协作边界

智能体可以读写当前用户空间，也理论上能直接修改 bare repo 或项目目录。平台不防智能体主动破坏自己的项目，而通过提示词、Skill、hooks、dirty 检测、备份 refs 和恢复反馈防止误操作。

### 2.2 强不变量

1. 认证用户只能访问自己的项目和仓库。
2. 已交付 revision 使用不可变 commit SHA 标识，并由 `refs/blade/revisions/task/<task_id>/<revision>` 保持提交可达。
3. main 更新依赖 Git ref lock 和非快进保护，不能静默覆盖。
4. 用户发起的合并请求必须持久、幂等、可重试。
5. 关闭未合并变更前必须保留可达归档 ref。
6. main 更新后项目目录最终可重建，dirty 文件不被静默覆盖。

## 3. 文件布局

```text
<user_home>/
  projects/
    .repos/
      p-<project_id>.git/                 # canonical bare repo
      .events/
        p-<project_id>/materialize-<sha>  # durable spool marker
    <project-visible-dir>/                 # main clone / runtime directory
  智能助手工作空间/
    <session_id>/                          # agent-owned clone
```

仓库路径始终由 `user_home + project_id` 推导；`dir_path` 只表示用户可见工作树，不能决定 canonical repo 路径。

## 4. 数据设计

### 4.1 保留的数据

`AgentBoardProject` 保留：

- id、user_id、name、description、dir_path、create_mode、status、timestamps、favorite。

删除：

- gitea_repo、gitea_host、gitea_pat。

`create_mode` 收敛为当前真实能力：

- `blank`：创建空目录；
- `local`：使用用户已有目录。

压缩包导入继续作为 multipart `import_zip` 输入，不新增虚假的 `archive` create_mode。

### 4.2 任务事件

复用 `AgentBoardTaskEvent.payload_json`，不新增 PR 表。

交付事件：

```json
{
  "kind": "change_revision",
  "branch": "task/42",
  "base_sha": "...",
  "head_sha": "...",
  "revision": 1
}
```

写入事件前，平台以 `refs/blade/revisions/task/<task_id>/<revision>` 锚定 `head_sha`。任务分支 tip 变化时创建下一 revision；重复读取同一 tip 不重复创建事件。内部 ref 不作为智能体协作分支，只负责避免冻结提交在分支移动或 Git GC 后丢失。

合并请求事件：

```json
{
  "kind": "merge_requested",
  "request_id": "project:42:head_sha",
  "head_sha": "..."
}
```

关闭事件：

```json
{
  "kind": "change_closed",
  "head_sha": "...",
  "archive_ref": "refs/blade/closed/task/42"
}
```

普通评审评论使用 `review_comment`；明确返工使用 `rework_requested`。只有后者把任务置 running 并启动/恢复 headless 会话。

### 4.3 变更投影

生命周期：

- `running`：任务尚未产生有效 change_revision；
- `review`：存在 delivered head，且 head 不是 main 祖先，也没有关闭事件；
- `merged`：delivered head 是 main 祖先；
- `closed`：存在 change_closed 事件。

可合并性单独返回：

- `clean`、`conflict`、`unknown`。

changes API 返回 task id 作为稳定 change id；diff 始终针对事件中冻结的 base/head，而不是移动分支 tip。

## 5. LocalProjectRepository

确定性 Git 能力放在 host 层，server route 只负责鉴权、DTO 和消息投递。

主要方法：

```text
repo_path(user_home, project_id)
bootstrap(project_root, repo_path, include_paths)
branch_tip(repo_path, branch)
record_revision(repo_path, task_id)
list_commits(repo_path, base_sha, head_sha)
diff(repo_path, base_sha, head_sha)
mergeability(repo_path, base_sha, head_sha)
archive_and_delete_branch(repo_path, task_id, head_sha)
restore_branch(repo_path, task_id)
materialize(repo_path, project_root)
archive_main(repo_path)
fsck(repo_path)
export_main(repo_path)
delete_repo(repo_path)
```

所有命令使用 argv，不调用 shell；task id 必须是正整数，ref 使用固定模板。

## 6. Bootstrap

不能 clone 覆盖已有非空项目目录。流程按现场状态处理：

1. 在 `<user_home>/projects/.repos` 创建 bare repo 和 hooks。
2. 若项目目录没有 `.git`，在原目录 `git init -b main`、配置 identity、按排除规则 commit、添加 local origin、push main。
3. 若已有 `.git`，保留工作树和历史，将原 origin 替换为本地 bare repo，再 push/mirror 需要的 main。
4. 若目录为空，正常 init/commit；空项目也创建一个允许后续开发的初始 commit。
5. 显式配置 bare repo `core.logAllRefUpdates=always`。
6. 若展示工作树干净且 HEAD 是 bare main 的祖先，fetch 后 fast-forward/reset 到 bare main；若 bare main 是本地 HEAD 的祖先则正常 push，本地提交与 bare main 都有独立提交时才判定分叉。
7. 安装 hooks 后校验 main 和工作树 HEAD 一致。

全过程在服务进程内的项目级锁下执行，Git ref 更新继续依赖 Git 原生跨进程锁；并提供失败回滚，不删除用户现有文件。当前部署不支持多个 Blade Server 进程共享同一用户目录。

本地目录创建模式在 copy 前解析 source 和目标真实路径；若目标位于 source 内部，说明用户选择了 `/root`、`/root/projects` 或其他管理区祖先，后端返回 400。前端同步禁用提交并提示选择具体项目叶子目录。

## 7. 智能体工作流

### 7.1 会话工作区准备

平台在首次模型调用前幂等准备 Git 工作树，保留会话中已同步的 `.agents/` 等平台文件：

- 主会话、项目初始化会话和合并会话检出并快进 `main`。
- 后台任务和返工会话创建或复用 `task/<task_id>`；远程任务分支已存在时快进到该分支。
- host 使用实际文件 URL fetch，准备完成后将 `origin` 设为容器内可访问的 `file:///root/projects/.repos/p-<id>.git`。
- 工作区存在未提交的已跟踪修改或 Git 准备失败时，不启动智能体，也不使用 hard reset 覆盖现场。

### 7.2 看板智能体

智能体直接在平台准备好的任务分支上开发，不再自行 clone 或创建分支。完成后 commit/push，调用 submit_result。后端不信任 LLM 回填 SHA，而从 bare repo 读取分支 tip，创建 change_revision 事件并把任务置 review。

### 7.3 主智能体

合并消息包含 task id、revision、base/head。主智能体：

1. clone 或 fetch；
2. 验证远端任务分支 tip 等于请求 head；
3. 查看 diff、运行验证；
4. 同步 origin/main；
5. `merge --no-ff` 指定 head；
6. push main；被拒后重新 fetch 和判断；
7. 不 force push。

主智能体可以拒绝或请求返工，理由记录 Agent Board。
用户提交的普通评审评论写入 `review_comment` 事件并显式设置 `actor=user`；它只参与评审讨论，不触发任务会话。明确的返工请求继续使用独立 `rework_requested` 事件。

## 8. 持久合并请求

UI merge endpoint：

1. 客户端提交用户画面中的 revision/head，后端鉴权并刷新最新 change_revision；
2. 若提交的 revision/head 与最新冻结值不同，返回 409，要求用户刷新并评审新版本；
3. 若 head 已合并，直接返回 merged；
4. 用 `project_id:task_id:head_sha` 作为幂等键写 merge_requested 事件；
5. 尝试投递到 origin/main conversation session；
6. 没有会话或会话繁忙时保留事件，返回 queued；
7. dispatcher 在会话可用、服务启动和任务查询时重试未完成请求。

dispatcher 在重试前检查最新关闭/恢复事件；处于 closed 的变更不再投递历史 `merge_requested`。merge endpoint 对 closed 状态返回冲突，用户恢复变更后才能重新请求。

diff 查询、合并和关闭都携带用户画面中的 revision/head。后端刷新当前任务分支后校验二者；不匹配统一返回 409。前端 diff 查询缓存键也包含 revision/head，使任务分支推进时自动切换到新缓存项，杜绝标题、按钮和 diff 指向不同版本。

现有内存 `pending_user_messages` 只作为正在运行 turn 的即时 append，不作为业务请求持久化层。

## 9. Hooks 与物化

### 9.1 pre-receive

- 拒绝删除 main；
- 拒绝 main 非快进；
- 拒绝非法任务 ref；
- 可设置对象/提交数量上限；
- 作为防误操作护栏，不作为对抗性安全边界。

### 9.2 post-receive

hook 运行在执行 file push 的进程/容器中，不能直接访问 server 进程内队列。它只在共享目录原子创建 marker，内容为 old/new/ref。

### 9.3 worker

- 轮询 `.repos/.events`；
- 启动时扫描补偿；
- 对同项目串行处理；
- 比较项目工作树 HEAD 与 bare main；
- clean 时 fetch + ff-only；
- dirty 时保留 marker 并记录告警；
- 成功后删除 marker并协调任务状态。

## 10. 关闭与历史保留

关闭操作在 repo lock 下：

1. 验证客户端提交的 revision/head 仍是最新 delivered head；
2. 创建或校验 `refs/blade/closed/task/<id>` 指向 head；
3. 删除 `refs/heads/task/<id>`；
4. 写 change_closed 事件。

Git ref 更新成功、DB 事件失败时，读取 archive ref 可补写事件；事件成功而 ref 不存在时返回异常并允许重试。归档 ref 保证 commit 不被 GC。

已合并任务分支可保留到项目清理阶段；如删除，同样先建立历史 ref或依靠明确的 merge commit 第二父提交。

## 11. 网页编辑

网页继续允许编辑项目展示目录，但提交时：

1. 创建一个 Agent Board 任务获取 task id；
2. 在临时 worktree 从 main 创建 `task/<id>`；
3. 确认没有未暂存的已跟踪文件修改，再把网页工作树的受控 diff 应用到临时 worktree；若存在则原样保留现场并拒绝发布；
4. commit/push；
5. 记录 change_revision；
6. 将展示目录恢复/物化到 main。

展示目录永远不 checkout 任务分支，网页提交永远不直接更新 main。
若临时任务创建后的 Git 发布失败，服务端删除该任务后再向用户返回冲突，不保留没有任务分支或冻结 revision 的网页编辑器任务。

## 12. API 设计

保留现有 URL 可减少前端改动，但响应改为站内 change 语义：

- `POST /projects/{id}/bootstrap`
- `GET /projects/{id}/changes`
- `GET /projects/{id}/changes/{task_id}`
- `GET /projects/{id}/changes/{task_id}/diff`
- `POST /projects/{id}/changes/{task_id}/merge`
- `POST /projects/{id}/changes/{task_id}/close`
- `POST /projects/{id}/changes/{task_id}/restore`
- `POST /projects/{id}/board-tasks/{task_id}/review-comments`
- `POST /projects/{id}/board-tasks/{task_id}/rework`

旧 `/pull-requests` API 直接删除，不保留双协议兼容。

## 13. 前端设计

- ProjectChangesPanel 使用“变更”而不是 PR/Gitea 术语；
- 生命周期与冲突状态分开展示；
- merge 点击后展示 queued/processing，刷新后仍从持久事件恢复；
- 没有主会话时展示“等待主智能体进入项目”；
- diff 使用冻结 revision；
- 关闭操作说明可恢复；
- 所有内部 API 使用 `apiFetch`/`apiFetchResponse`，禁止原生 fetch；
- 删除 Gitea 创建入口、仓库链接、设置项和 token 文案。

## 14. 删除范围

删除 Gitea 专属：

- server route/client/credential/env 注入；
- AgentBoardProject 字段及 store 映射；
- CLI flags/types/output；
- SDK OpenAPI types；
- web create dialog、settings、repo links、runtime PR URL；
- import/export 对 Gitea archive 的依赖；
- Skill、角色、测试和调试文档；
- Gitea branch protection 与 credential tests。

OpenAPI 类型通过项目生成流程重新生成，不手工保留废字段。

当前通用项目导出格式以 main 展示目录为代码快照，不携带 bare repo 对象库。导入时必须丢弃 `change_revision`、`merge_requested`、`merge_dispatched`、`change_closed`、`change_restored` 等依赖原仓库对象的事件，并把受影响的 review 任务重置为 todo；普通评论和其他业务事件继续导入。这样不会展示无法 diff、关闭或恢复的悬空 SHA。完整迁移未合并分支需要未来单独设计带 ref 重映射的仓库 bundle 格式。

## 15. 测试策略

### 单元测试

- bootstrap 各目录状态；
- branch/revision/status/mergeability；
- archive/delete/restore；
- main 非快进保护；
- durable marker 和 worker；
- dirty 物化；
- merge request 幂等和恢复；
- 路径隔离与参数注入。

### 集成测试

- 两个 clone 并行 push；
- 移动任务分支不改变已冻结 revision；
- 两个 main push 恰好一个成功；
- 评论与返工语义分离；
- web edit 生成 task change；
- export 只导出 main tracked files。

### 前端测试

- changes list/detail/diff；
- lifecycle/mergeability；
- queued merge refresh；
- close/restore；
- 无 Gitea 文案和原生 fetch。

### E2E

Factory V3 在没有 Gitea 容器和 GITEA 环境变量时完成项目创建、首份成果、bootstrap、拆卡、并行开发、评审、合并、物化、预览和导出。

## 16. 安全考虑

- canonical repo 路径只由认证用户 home 和 project id 计算；
- 不允许客户端提交路径/ref；
- Git 命令使用 argv 和固定环境；
- hooks 使用固定模板和绝对安全目录；
- 项目代码执行继续受沙盒限制；
- 智能体对自己仓库的主动篡改不在当前威胁模型中；若未来引入不可信第三方智能体或合规审批，再升级为只读仓库 + 独立写入服务。
