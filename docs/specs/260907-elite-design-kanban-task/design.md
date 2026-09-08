# 专业设计对齐看板任务机制

## 背景

`blade elite-design create` 原来自己建一条独立会话，然后打印一段带 `_meta.ui(target=preview)`
的 JSON，把 `/elite-design/<sessionId>` 推到右侧「专业设计」页签里用 iframe 渲染。

这条链路有三个问题：

- 专业设计是一次**独立的、要跑很久的委派工作**，语义上就是一张派给智能体的任务卡，却绕开了
  仓库已有的看板任务机制，自己走 `POST /api/sessions`，进度、停止、返工都不在看板上。
- 右侧面板是**当前会话的附属视图**。设计会话本身有完整的工作台页（原型 + 演示 + ChatView），
  塞进 iframe 只是把整页缩到一个页签里，还带来一整套按会话持久化面板 URL 的状态
  （localStorage、历史 `tool_ui` 扫描、一次性播放 URL）。
- 用户找不回它。面板挂在发起对话上，换个对话就没了；设计会话本身又因为不在对话列表里而无从进入。

## 方案

**`blade elite-design create` 派一张看板任务，任务出现在左侧对话列表里，点开是工作台整页。**

### 派任务

`create` 改为 `POST /api/agent-board/projects/{board}/board-tasks`：

- `assignee_type=agent`，`solution_id=elite-design`，`biz_role_id=elite-design-designer`
- `description` 放原样需求，`title` 放业务短名（`--title`，不给则截需求首行）
- `origin_session_id` 取 `BLADE_SESSION_ID`
- 看板按 kanban 的既有规则解析：给了 `--project-id` 用它，否则用当前对话自己的任务看板

看板任务的运行、停止、返工、工作区准备全部复用既有机制。服务端只改一处，见下。

### 服务端唯一的改动：专业设计任务的工作区不清理

看板任务成功后会删掉自己的工作区（`_settle_successful_run` → `cleanup_task_workspace` →
`shutil.rmtree(worktree_root)`）。默认的 `sandbox` 运行时 + 干净的 git 项目走的正是
`git_worktree` 这条路，所以**任务一交付，`product-spec/` 就没了**：用户点进工作台只会看到空态，
`blade elite-design export` 也拿不到东西。

普通任务的工作区只是执行现场——交付内容已经提交到任务分支，删掉目录省盘。专业设计任务不是：
它交付的原型就是工作区里的活文件，用户交付之后还要打开它、继续跟设计智能体改。所以
`_workspace_is_scaffolding(run)` 对 `solution_id == elite-design` 的 run 返回 False，跳过
`cleanup_task_workspace`；后台任务收尾（`stop_all_background_tasks`）照旧。

返工路径不受影响，而且更顺：返工用 `reuse_execution=True` 建新一代 run，`_load_run_workspace`
先判 `task_workspace_is_registered`——worktree 还在就直接复用（原型也还在），不必再从任务分支
`reopen_task_workspace` 重新拉一份。worktree 路径和任务分支都带随机 `short_id`，即使真的重开
也不会跟保留下来的那份撞名。启动时的孤儿扫描按 `task.execution_json` 建 `known_roots`，
保留下来的工作区在名单里，不会被回收。

### 标识：任务号，不是会话号

`create` 返回时任务还在排队，没有会话。因此本命令族对外只暴露**任务号**：
`status / send / show / play-* / export` 都收任务号，先读卡片再解析出 `session_id`。
这同时修掉一个隐患——返工和接管会把 `task.session_id` 换成最新一次，记会话号会指向一个
已经不干活的旧会话。

`status` 的就绪判据用卡片 payload 里的 `runtime_state == "success"`，不用卡片状态：
`settle_task_run` 对任何终态的 run 都把卡片置成 `review`，失败和被停也一样，拿 `review`
当就绪会把残缺原型当成交付物播出去或导出。失败时把 `runtime_err_msg` 一并打出来。

### 可见性：在服务端解决，不在前端加特判

`_dispatch_agent_task` 给专业设计任务建的是**前台会话**（`is_headless=False`），标题直接用任务
标题、不加「看板任务 - 」前缀（和 `start_board_task` 的人工接管一致）。左侧对话列表本来就按
`is_headless` 过滤，所以它按普通会话的规则自然显示——前端不需要、也不应该再写一条「看板任务
但要显示」的特判去盖上游。

改成前台会话牵出一处连带修正：`interrupt_stale_local_chats` 用 `is_headless` 当"有自己的启动
恢复路径"的代名词，而这个代名词现在不成立了——专业设计任务也是看板派的智能体执行，有
`recover_task_runs` 管它。改成按「这条会话是不是某个 `agent_board_task_run` 的会话」来认：人工
接管的看板会话没有 run，它就是普通交互会话，仍该被结算。

### 入口

`web/apps/web/src/lib/design-sessions.ts` 只放"它跟普通对话不一样"的那部分：

- `isEliteDesignSession`：`solution_id === "elite-design"`。会话链接行本来就带 `solution_id`，
  `GET /api/agent-board/projects/{id}/sessions` 已经返回它，不需要新字段、不动 DB。
- `eliteDesignStudioPath(sessionId, projectId?)`：挂在软件工厂项目下就给
  `/p/<projectId>/elite-design/<sessionId>`（和 `/p/:id/chat/:sid` 一致），没有项目的走
  `/elite-design/<sessionId>`——对话自己的任务看板不是项目，硬拼出 `/p/{容器号}` 点进去是死链。
  两条路由指向同一个工作台页，都在 `App.tsx` 的外层 Switch 里，先于 `MainApp` 匹配。

侧栏行为：专业设计任务用「专业设计」页签那个魔法棒图标（不是普通会话的对话气泡），点击导航到
工作台整页而不是普通聊天页；并且**不挂到发起对话下面**——挂上去会被默认收起的「展开看板对话」
藏起来，等于没显示，它就和普通对话同级排在列表里。

指向设计会话的地址在**每个入口就生成对的那个**，不靠项目页加载后二次跳转（那样会先开一个错的
标签页再弹一个对的）：侧栏行、看板卡片的会话链接（`getTaskConversationUrl`）、协作树的会话
节点、「我的待办」的查看会话，四处都走 `eliteDesignStudioPath`。`/p/:pid/chat/:sid` 上的重定向
保留，只当历史链接的兜底。

工作台整页左边挂软件工厂侧栏（`StudioFactorySidebar`）：设计任务是项目里的一条会话，不给侧栏
用户从这里就"掉出"软件工厂了，回不到别的对话。只在这条设计会话确实挂在软件工厂项目上时才显示
——对话自己的任务看板不是项目，`/p/{id}` 那个壳不存在，给它挂侧栏点哪都是死链，所以判据是
"看板 id 能不能在软件工厂项目列表里找到"。侧栏放在工作台本体外面而不是塞进 `.elite-studio-root`
里：后者的字体和色板是设计侧那一套，塞进去侧栏会跟着变样。侧栏可收起：默认跟着屏宽走
（≤1440px 收成 rail），用户自己收/展过之后就听他的，不再被屏宽改回去。

CLI 打印的仍是不带项目号的那条：它只拿得到看板号，分不清那是软件工厂项目还是对话自己的任务
容器，拼错了就是死链；不带项目号的地址在两种情况下都成立，工作台自己会把项目认出来。

CLI 侧对应地要认 solution：任务号是整个看板共用的编号空间，`loadEliteDesignTask` 读到卡片后
拒绝非 `elite-design` 任务——否则 `show`/`play-*` 会把普通任务会话带进专业设计工作台，
`export` 还会去下别的任务会话的 `product-spec`。

### 拆掉推送链路

删掉右侧「专业设计」页签及其全部状态：`FileAreaTab` 里的条目、`RightPanel` 的页签与 iframe、
`ui-store` 的 `eliteDesignPreviewUris` / `activeEliteDesignPreviewUris` 与 localStorage 持久化、
`event-bridge` 与 `ToolCallBlock` 的路由分支、`ui-meta` 的 `isEliteDesignPreview`。
`show` / `play-modules` / `play-story` 不再发 `_meta.ui`，改成把工作台地址（play-* 带播放参数）
打印到 stdout，由智能体转达给用户。

## 不做什么

- **不给看板任务加"独立工作区"能力**。设计任务仍按现有机制拿项目工作区或它的 git worktree，
  只是成功后不再清理。
- **不改工作区回收策略本身**：保留下来的设计工作区不会自动过期，活到项目被删为止
  （`delete_project` 已经会遍历 `task.execution_json` 逐个 `cleanup_task_workspace`）。
- **不动 `EliteDesignStudioPage` 本身**，也不动 `/elite-design/:sessionId` 与
  `/sol/elite-design/sess/:sessionId` 两条路由。
- **`create` 不再收 `--file`**。原来它把参考文件传进新建的设计会话工作区；现在 `create` 返回时
  任务还在排队、没有会话可传。要补参考材料用 `blade elite-design send <任务号> ... --file`。
- **不做历史兼容**。已经推送过面板的老会话，刷新后不再有「专业设计」页签；那些设计会话仍可
  通过工作台路由直接打开。
- **不解决多人协作下的跨用户访问**：看板任务会话属于项目所有者，其他成员打开工作台读设计会话
  文件仍受既有权限约束，与其它看板任务会话一致。
