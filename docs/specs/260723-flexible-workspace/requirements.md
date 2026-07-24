# 软件工厂灵活工作区需求文档

## 简介

软件工厂当前把“开始聊天”“创建项目”和“创建平台内部 Git 仓库”绑定为同一个动作。此次改造将三者解耦：普通输入只创建独立 Session；用户导入目录或 Git 仓库时直接创建 Project；普通对话中的智能体也可以在用户明确需要后创建 Project。Session 与 Project 的所有工作能力统一读取唯一的 `workspace_path`。

本需求不迁移历史 Session 或历史 Project，不保留旧的隐藏版本库、ChangeRevision 或待确认修改流程。

## 架构决策

- **D-01：唯一工作路径。** 独立 Session 由 Session Meta 持有唯一、可变的 `workspace_path`；Session 关联 Project 后，只读取不可重绑的 `Project.workspace_path`。
- **D-02：聊天与项目解耦。** 软件工厂首页直接发送只创建独立 Session，不创建 Project，不执行 `git init`。
- **D-03：导入即项目。** 选择本地文件夹或 Git 导入成功时，平台原子创建 Project 与首个 Session。
- **D-04：顶级 CD 是独立 Session 的重操作。** 工具一次调用生效，`path` 与 `copy_current_files` 均为必填；Project Session 拒绝执行。Bash 内 `cd` 继续保持进程局部语义和 `cwd_reset_note`。
- **D-05：Project 创建由智能体显式选择路径。** 普通对话由智能体执行 `blade project create <path>`；目标不同则复制当前全部用户文件，目标相同则原地登记，成功后同轮切换工作目录。
- **D-06：不创建平台内部 Git 仓库。** Workspace 自身的 Git 是唯一事实源；创建 Project 不改变目录的 Git 性质。
- **D-07：看板按实时 Git 能力调度。** 干净、有 HEAD、位于明确分支的 Git 仓库使用临时 worktree；其他现场使用共享目录串行执行。
- **D-08：结果只交回父智能体。** 看板智能体提交结构化结果；Git worktree 模式还必须自行提交 Git commit。平台只读取现场并把交接信息发送给派发任务的会话，代码整合继续由主智能体使用标准 Git 完成。
- **D-09：平台不删除持久 Workspace。** 删除 Session 或 Project 只删除平台状态、关联与任务临时资源。只有尚未成功的创建事务半成品以及 `~/.blade/worktrees` 临时目录可由平台回滚或回收。
- **D-10：可信内网下保持最小机制。** 不增加 provider 选择、ownership 类型、保留目录清单、Git hooks、专用 merge/apply/discard 工具或额外全局锁。

## 需求

### 需求 1 - Session 状态与 Workspace 分离

**用户故事：** 作为软件工厂用户，我希望会话历史和平台运行数据不混入业务目录，以便自由选择工作位置且项目文件保持整洁。

#### 验收标准

1. 当创建持久独立 Session 时，系统应把默认 `workspace_path` 设置为当前 runtime 中的 `~/智能助手工作空间/<session-id>`。
2. 当 Session 未关联 Project 时，系统应把唯一 `workspace_path` 持久化到 Session Meta。
3. 当 Session 关联 Project 时，系统应仅从 `Project.workspace_path` 读取工作目录，不保留第二份可分叉的运行值。
4. 系统应把会话历史、事件、压缩归档和 Solution/Skill 快照保留在 Server 侧状态目录。
5. 系统应把智能体需要读取的后台运行文件和会话 Skill 运行副本放在 runtime Home 的 `~/.blade/runtime/<session-id>`。
6. 系统不应在持久 Workspace 中写入 `.agent`、平台 Skill 快照或其他平台状态文件。
7. 当 `workspace_path` 不存在时，发送消息和派发任务应返回“项目文件夹已被移动或删除”的业务错误，不应自动重绑。

### 需求 2 - 所有工作区消费者读取唯一路径

**用户故事：** 作为用户，我希望聊天工具、目录树、看板、预览和发布始终指向同一个目录，以免看到互相矛盾的文件。

#### 验收标准

1. 当任意工具调用开始时，ToolCallContext 应动态读取当前权威 `workspace_path`。
2. 当同一轮中工作路径发生变化时，后续 Bash、File、Fork 和提示词构建应使用新路径，无需重启会话。
3. 文件树、文件监听、预览和发布不应通过 `session_id` 拼接或猜测工作目录。
4. 当 Fork、BgBash 或预览已经启动后发生顶级 CD 时，既有运行实例应继续使用启动时路径；新实例应使用新路径。
5. Bash 内部 `cd` 执行结束后，后续工具应恢复到最新权威 `workspace_path`，并继续返回 `cwd_reset_note`。

### 需求 3 - 独立 Session 顶级 CD

**用户故事：** 作为用户，我希望明确要求后，智能体可以把当前独立会话永久切换到另一个目录，并决定是否携带已有文件。

#### 验收标准

1. 系统应提供顶级 `CD(path: string, copy_current_files: boolean)` 工具，两个参数均为必填。
2. 工具描述应明确说明这是永久改变整个工作目录的重操作，只能在用户明确要求时使用。
3. 当 Session 已关联 Project 时，CD 应返回业务错误且不改变任何状态。
4. 当目标目录不存在、不可访问或位于 `~/.blade` 内时，CD 应失败且保留原路径。
5. 当 `copy_current_files=false` 时，CD 不应复制文件。
6. 当 `copy_current_files=true` 时，CD 应复制全部用户文件和隐藏文件，包括 `.git`，但不复制平台状态。
7. 当目标存在同名路径或复制失败时，CD 不应覆盖目标，且应回滚本次新建的文件并保留原路径。
8. 当 CD 成功时，系统应持久更新 Session `workspace_path`，产生 `workspace_change`，并在对话中显示可重载的系统通知。

### 需求 4 - 软件工厂首页入口

**用户故事：** 作为用户，我希望可以直接聊天，也可以从已有本地目录或 Git 地址开始，而不需要理解技术模式。

#### 验收标准

1. 当用户在软件工厂首页直接发送时，系统应只创建 app-dev 独立 Session 并发送消息。
2. 首页输入框应提供单一“导入”入口，弹窗内提供“选择本地文件夹”和“从 Git 地址导入”。
3. 当用户选择本地文件夹成功时，系统应原地创建 Project 与首个 Session，并将所选目录写入 `Project.workspace_path`；不得复制、移动或初始化 Git。
4. 当用户提供 Git URL 与父目录时，界面应在执行前展示最终目录。
5. 当 Git clone 成功时，系统应以 clone 目录原子创建 Project 与首个 Session。
6. 当目标目录已存在、clone 失败或凭证不足时，系统不应创建 Project/Session，并应清理本次 clone 创建的半成品目录。
7. 前端新增请求应使用 `apiFetch` 或 `apiFetchResponse`。

### 需求 5 - 智能体创建 Project

**用户故事：** 作为从普通对话开始的用户，我希望智能体在确认需要长期项目后选择一个易读目录创建 Project，并继续使用已有工作成果。

#### 验收标准

1. Blade CLI 应提供 `blade project create <path>`，并使用当前 Session 身份调用平台 API。
2. 当当前 Session 已属于 Project 时，再次创建应返回业务错误。
3. 当目标规范路径等于当前 `workspace_path` 时，平台应原地登记 Project，不复制文件。
4. 当目标不同且尚不存在时，平台应创建目标并复制当前全部用户文件、隐藏文件和上传资料。
5. 当目标不同且已经存在时，平台应拒绝覆盖或自动追加内部 ID。
6. 成功后平台应创建 Project、写入 `Project.workspace_path`、关联当前 Session，并立即让同轮后续工具在项目路径工作。
7. 成功后系统应显示“项目已创建、文件已复制/原地登记、后续工作目录”的持久系统通知，再刷新目录树。
8. 任一步骤失败时，平台应回滚本次新建目录与 Project 记录，保留原 Session 路径。
9. Project ID 不应参与用户目录命名；Project 创建不应执行 `git init`。

### 需求 6 - Project 生命周期与删除

**用户故事：** 作为用户，我希望 Project 始终指向创建时选择的目录，删除平台记录时业务文件仍然保留。

#### 验收标准

1. Project 创建后不应提供修改 `workspace_path` 的接口。
2. Project Session 的顶级 CD 应被拒绝。
3. 删除 Project 应删除其平台记录、关联 Session 状态和任务临时资源，但不得删除 `Project.workspace_path`。
4. 删除 Session 默认不得删除其持久 Workspace。
5. 仅当用户在删除独立 Session 时显式勾选“同时删除工作文件”，且路径正是该 Session 默认目录时，系统才可删除该默认目录。
6. “重置我的电脑”现有能力可继续清理整个用户工作空间。

### 需求 7 - 看板任务执行策略

**用户故事：** 作为用户，我希望看板在可以安全隔离时并行工作，在不适合隔离时自动排队，而不要求我做 Git 选择。

#### 验收标准

1. 每次派发任务时，平台应快照 `Project.workspace_path` 并实时检查仓库状态，不保存永久“Git 模式”。
2. 当 `git rev-parse --show-toplevel` 失败、HEAD 不存在、处于 detached HEAD、存在冲突或 `git status --porcelain --untracked-files=all` 非空时，任务应使用共享目录。
3. 共享目录任务应按 runtime 绑定和规范路径取得 WorkspaceLease，并与主聊天按到达顺序串行。
4. 当仓库干净、有 HEAD 且位于明确分支时，平台应创建 `blade/task/<task-id>-<short-id>` 分支。
5. 临时 worktree 应位于 `~/.blade/worktrees/<project-id>/<8位Base32短ID>`；若 Project 路径位于仓库子目录，任务应从 worktree 的对应子目录启动。
6. Git worktree 任务之间以及它们与主 Workspace 应可并行，且不得修改 `Project.workspace_path`。
7. 如果 `git worktree add` 失败，任务应等待或失败并说明原因，不得静默退回共享目录。
8. 平台只应使用 WorkspaceLease 与短时 RepoAdminLock，不增加其他全局锁。

### 需求 8 - 看板结果交接与清理

**用户故事：** 作为派发任务的主智能体，我希望获得足够的结构化结果和 Git 现场信息，自主检查和整合子任务。

#### 验收标准

1. 看板任务应使用 headless `submit_result` 提交受 output schema 约束的 TaskResult。
2. Git worktree 模式下，看板智能体应在 submit_result 前使用标准 Git 提交全部修改。
3. 当 worktree 仍有未提交内容时，submit_result 应返回工具错误并允许智能体继续运行重试，不应结束任务。
4. 验证通过后，平台应读取 branch、target_branch、base_sha、head_sha、commit_count、diffstat 和稳定 repo_identity。
5. 平台应停止任务后台进程，删除临时 worktree 并执行 `git worktree prune`，但保留任务分支。
6. 平台应把 TaskResult 与执行交接信息只发送给任务记录的 `origin_session_id`；不得回退到任意其他项目会话。
7. 共享目录结果应携带 `mode=shared_workspace`、`changes_already_applied=true` 和 `serial_reason`，且不含 Git 字段。
8. Git worktree 结果应携带 `mode=git_worktree`、`changes_already_applied=false` 与 Git 交接字段。
9. 主智能体应继续使用普通 Bash/Git 检查、merge、rebase、cherry-pick 或删除分支；平台不应新增 Revision、apply/discard 或冲突处理工具。
10. 看板 UI 只展示任务状态和结果摘要，不应要求用户点击“接受修改”。

### 需求 9 - 实时与历史一致性

**用户故事：** 作为用户，我希望刷新页面后仍看到相同的路径变化和任务结果，不因传输通道不同而困惑。

#### 验收标准

1. `workspace_change` 应包含 from、to、copy_current_files、source、可选 tool_call_id，以及 Project 创建时的 project_id、项目名称和 files_copied。
2. WebSocket 流式投影与 REST 历史投影应生成相同的工作区系统通知。
3. workspace_change 到达后，界面应先展示路径变化说明，再更新当前目录标识并刷新文件树/监听根。
4. 看板任务交接记录应可按 task_id 查询完整 TaskResult、日志与验证输出，而不把子智能体完整上下文自动注入主会话。
