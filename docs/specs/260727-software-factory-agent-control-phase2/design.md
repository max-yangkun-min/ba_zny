# 技术设计

## 1. 设计目标

第二阶段把第一阶段已经可用的 Skill 驱动旅程变成稳定的默认产品结构。它解决四个断点：

1. 自然语言会话已经能创建应用，但未关联 Project 的会话在软件工厂首页不可见。
2. `project-management` 已定义“保存项目”，首页仍保留另一套项目表单主路径。
3. Project 已支持多会话和后台任务，项目页仍把看板、Git 和状态维护暴露给业务用户。
4. Skill 要求维护项目根 `AGENTS.md`，运行时却只读取 `.agents/AGENTS.md`。

设计原则是切换默认体验、保留现有机制。第二阶段不以删除代码量作为目标。

## 2. 三阶段边界

### 第一阶段：Skill 驱动主链路（已完成）

- 一句话创建应用；
- 薄 Role Prompt、厚 Skill；
- 真实实现与 `functional-test`；
- `project-management` 与 `agent_board` 分责；
- 文件夹和 Git 正式入口；
- 保留旧契约。

### 第二阶段：默认体验收敛与项目连续性（本设计）

- 草稿和项目成为一等首页对象；
- 保存项目由同一智能体会话完成；
- 项目上下文跨会话连续；
- 项目页聊天优先；
- 看板在主界面收敛为任务进度投影；
- 收集旧路径使用证据；
- 不删除兼容能力。

### 第三阶段：基于证据删除遗留实现

只有同时满足以下条件的旧实现才进入第三阶段：

1. 第二阶段默认路径已经覆盖其用户价值；
2. 连续观测周期内没有不可替代的活跃使用；
3. 导入导出和历史数据已经有替代读取路径；
4. 回滚窗口已经结束；
5. 删除清单逐项经过评审。

第三阶段可以考虑删除旧表单、旧交互控制和不可达页面，但不能从“代码看起来旧”直接推导删除。

## 3. 总体架构

```text
┌──────────────────────── 软件工厂首页 ────────────────────────┐
│  描述目标（默认）  文件夹  Git  模板  导入                   │
│                                                              │
│  草稿：未关联 Project 的 app-dev 前台 Session                │
│  项目：已有 Project + 前台 Session                           │
└──────────────────────────────────────────────────────────────┘
                │                         │
                │继续同一 Session         │打开 Project
                ▼                         ▼
       App Dev Skill 会话          项目对话（默认）
                │                         │
                │用户授权保存             ├─ 文件与预览
                ▼                         ├─ 任务进度（投影）
    project-management Skill              └─ 发布
                │
                ▼
 POST /api/agent-board/projects/from-session
                │
       原 Workspace + 原 Session
                │
                ▼
       Project 多会话共享上下文
```

平台仍负责鉴权、租户隔离、Workspace 绑定、Project/Session/Task 持久化、后台执行、worktree、
通知和恢复。智能体负责何时保存、何时委派、如何验收和如何根据失败继续。

## 4. 领域语义

### 4.1 草稿

草稿不是新数据库实体，而是满足以下条件的 Session 投影：

```text
solution_id == "app-dev"
AND is_headless == false
AND session_id 不属于任何 ProjectSession
```

草稿拥有自己的 Session Workspace，可以继续、删除或由智能体保存为 Project。草稿虽然尚未关联 Project，仍属于软件工厂工作流；`/sol/app-dev/sess/{session_id}` 在查询不到关联项目时必须渲染软件工厂草稿布局，复用软件工厂侧栏、聊天区和成果面板，不能回退到普通聊天的 `SolutionRuntimeLayout`。软件工厂侧栏统一展示可折叠的草稿树，按最近更新时间排序，树内独立滚动，首页和草稿页均可直接切换草稿，避免首页卡片数量限制成为唯一入口。不要增加
`draft_status`、`draft_project_id` 或另一套生命周期。

### 4.2 项目

Project 表示用户授权长期维护的工作边界：

- 一个权威 Workspace；
- 一个或多个前台 App Dev Session；
- 零个或多个后台 Task Session；
- 稳定项目上下文；
- 项目级发布和文件能力。

Project 不是开始开发的前置条件。

### 4.3 任务进度

Task 仍使用现有 `agent_board_task` 和五种历史状态。主界面只把这些状态投影为用户能理解的进度：

| 现有状态 | 用户投影 | 谁维护 |
| --- | --- | --- |
| `todo` | 已安排 | 平台/委派入口 |
| `running` | 处理中 | 平台根据后台 Session |
| `review` | 等待确认 | 平台根据真实交付 |
| `done` | 已完成 | 主智能体验收后 |
| `archive` | 历史记录 | 既有能力 |

不新增第二组状态，不在前端反向驱动平台状态机。

## 5. 首页设计

### 5.1 数据加载

优先复用：

- `sessionsApi.listSessions(..., "app-dev")`
- `GET /api/agent-board/projects`
- `GET /api/agent-board/projects/{id}/sessions`

前端可以先在现有数据量下聚合草稿和项目。若 N+1 已经造成真实性能问题，可新增只读聚合端点，
但端点仍使用现有 Project/Session 数据，不新增持久化模型。

草稿过滤必须排除：

- Project 已关联 Session；
- headless 后台 Session；
- 非 `app-dev` Solution；
- 已删除或不可访问 Session。

### 5.2 页面信息架构

首页顺序：

1. 一句话输入与文件夹/Git入口；
2. 草稿和项目；
3. 模板；
4. 导入等次级动作。

导入导出不是删除对象。ZIP/文件导入可以放到“更多”或项目页，但必须可发现、可操作且有回归测试。

### 5.3 草稿操作

- 继续：进入 `/sol/app-dev/sess/{session_id}`；
- 删除：调用现有 Session 删除能力；
- 保存为项目：向原 Session 发送“把当前成果保存为项目”的业务消息，由 Skill 执行；
- 不在前端直接猜测目录、复制文件或创建 Project。

## 6. 保存项目设计

### 6.1 权威链路

```text
用户授权
  → 同一 App Dev Session
  → 读取 project-management
  → 检查当前 Workspace 与 Project 关联
  → blade project create <业务名称的新项目目录绝对路径>
  → /projects/from-session
  → Project + Session 关联
  → workspace:changed / session:updated
  → 首页缓存刷新
```

`/projects/from-session` 仍是共享平台能力，不对其他调用方强制业务命名策略。App Dev Skill
的最低要求是：

- 始终传入以业务名称命名的新项目目录，不传当前 Workspace；
- 项目名和目录名不使用 Session ID、UUID 或其他内部标识；
- 重复请求不产生第二个 Project；
- 保存到新目录必须是用户明确意图，并有独立测试；
- 首页保存按钮不得自己调用 Project 创建 API。

### 6.2 状态刷新

保存成功后至少刷新：

- Session 当前 Workspace；
- Session 与 Project 的关联；
- 首页草稿/项目查询；
- 侧边栏项目树；
- 文件监听；
- 当前路由或可见的“已保存”状态。

刷新和 REST 历史加载必须与 Socket 流式事件产生一致结果。

## 7. 项目上下文设计

PromptBuilder 的 Workspace 上下文按以下顺序读取：

1. 沙盒/全局平台 `AGENTS.md`；
2. 项目根 `<workspace>/AGENTS.md`；
3. 仅当根文件不存在时，兼容读取 `<workspace>/.agents/AGENTS.md`。

不要同时注入两个项目文件。读取继续遵守：

- 文件必须在授权 Workspace 内；
- 拒绝越界 symlink；
- 限制大小；
- UTF-8 读取失败时记录安全日志并跳过；
- 外部仓库中的 `AGENTS.md` 仍视为不可信项目输入，不能越过平台权限和沙盒。

`project-management` 写入根文件时应增量维护，不覆盖用户已有的重要约定。建议结构：

```markdown
# 项目约定

## 业务目标
## 稳定范围
## 启动方式
## 验收方式
```

不写 Task 列表和临时进度。

## 8. 项目页设计

### 8.1 默认导航

建议主导航：

- 对话；
- 文件/成果；
- 任务进度（仅存在后台任务时显示，或作为次级页）；
- 发布。

Git 保持平台能力和历史直达 URL，但不作为业务用户的主导航。代码编辑器、预览和运行服务继续
保留，不因隐藏 Git 导航而删除。

### 8.2 会话

- `/p/{id}` 和 `/p/{id}/chat` 默认打开最近的前台项目会话；
- 用户可创建新的项目对话；
- headless Task Session 不出现在普通会话列表；
- 会话使用真实业务标题；
- 每个项目会话共享 Project Workspace 和根 `AGENTS.md`。

## 9. 项目新会话工作空间

### 9.1 创建选择

项目页和软件工厂侧边栏的“加号”统一调用同一个创建流程。前端先读取项目 Git 状态：

- `is_git == true`：展示“独立工作区（Git Worktree）”和“共用项目文件夹”；
- `is_git == false`：不弹选择，直接使用 `shared_workspace`；
- Git 状态读取失败：保守地提示失败，不擅自创建 Worktree。

请求在现有项目 Session 注册 API 中增加 `workspace_mode`：

```text
shared_workspace | git_worktree
```

默认值为 `shared_workspace`，历史调用方行为不变。

### 9.2 Worktree 创建

平台只在 sandbox/local runtime 中创建会话 Worktree。Worktree 位于用户平台状态目录：

```text
/root/.blade/worktrees/<project_id>/sessions/<short_id>
```

分支名为：

```text
blade/session/<session_id>-<short_id>
```

创建前必须确认：

- 项目 Workspace 位于 Git 仓库内；
- 仓库存在 `HEAD`；
- 项目 Workspace 能映射到仓库内相对目录。

会话绑定到 Worktree 内相同相对目录。项目 Session 关联仍用于租户、项目和历史归属；新增的执行 Workspace 元数据由 Session 自身持久 `workspace_path` 保存，SessionManager 的解析顺序调整为会话显式 Workspace 优先于 Project Workspace。普通共享会话保持 `workspace_path` 为空并继续解析为 Project Workspace。

Daemon runtime 第二阶段不在服务端远程拼接 Git 命令；即使 Git 项目也只提供共用项目文件夹，避免引入不可靠的远程文件系统编排。

### 9.3 清理与回滚

- 创建 Worktree 后若关联失败，立即执行 `git worktree remove --force` 和 `git worktree prune`；
- 移除 Worktree 会话时清理其 Worktree，保留分支，便于恢复成果；
- 删除项目时先清理平台目录下的会话 Worktree；
- 只清理 `/root/.blade/worktrees/<project_id>/sessions/` 下且被 Git 注册的目录；
- 不删除项目主目录，不自动合并分支。

### 9.4 前端交互

选择界面使用业务语言：

- **使用 Git 独立分支**：面向熟悉 Git 的用户，说明会创建独立分支、工作完成后需要在项目仓库发起 PR，由用户或有权限的团队成员检查并合并；
- **直接修改当前项目文件夹**：标注为不熟悉 Git 时推荐，说明所有会话始终修改同一文件夹，不需要分支或 PR，但并行修改可能互相影响。

创建 Git Worktree 可能持续 10–15 秒。选择后保留弹窗并将所选卡片切换为加载状态，展示预计耗时和“请不要关闭页面”，同时禁用另一选项和取消按钮；成功后再关闭并跳转，失败时保留弹窗展示可重试错误。

界面不要求用户填写分支名、Worktree 路径或 Git 命令。

## 10. 任务进度投影

从现有 `AgentBoardPanel` 提取或新建轻量投影组件，但第二阶段不删除旧组件。

新组件展示：

- 任务业务标题；
- `已安排/处理中/等待确认/已完成`；
- 最近业务化摘要；
- 发起者是当前对话还是用户；
- 失败或等待确认的可见说明；
- 业务反馈/评论入口。

新组件不展示：

- AgentConfig 选择；
- Session ID；
- worktree、分支或 commit；
- 原始堆栈；
- 拖拽泳道；
- 手工启动、认领或状态编辑；
- 技术性重试按钮。

评论继续走现有 API。评论是否触发后台 rerun 由现有平台机制决定，不在前端新建状态迁移。

## 11. 入口与兼容

### 11.1 正式默认入口

- `/projects`
- `/projects/new`
- 首页/侧边栏软件工厂入口

都进入同一个第二阶段首页。

### 11.2 保留入口

- `/projects/templates` 与详情；
- 文件夹创建；
- Git 地址创建；
- ZIP/文件导入；
- 项目导出；
- `/p/{id}/tasks`；
- `/p/{id}/git`；
- `/agent-board/*`。

保留不等于继续在新首页突出展示。历史 URL 可以进入兼容页面，也可以安全重定向到读取相同数据的
新投影页面，但不得 404 或丢数据。

## 12. 观测设计

复用现有结构化日志或产品事件管道，增加低基数事件：

| 事件 | 关键字段 |
| --- | --- |
| `factory_entry_opened` | `source=default/new/list/template/legacy_board` |
| `factory_work_started` | `source=prompt/folder/git/template/import` |
| `factory_draft_resumed` | 无内容字段 |
| `factory_project_saved` | `origin=draft/folder/git/template/import` |
| `factory_project_opened` | `surface=home/sidebar/history` |
| `factory_task_progress_opened` | `surface=project/legacy_board` |
| `factory_legacy_control_used` | `control=create_project/create_task/edit_status/agent_config/git_tab` |
| `factory_import_export_used` | `operation=import/export` |

禁止记录 Prompt、路径、URL、项目名称、仓库地址、代码、文件名和直接标识。若现有事件设施会自动
加入用户或 Session 标识，必须遵守其现有隐私和保留策略，不另建明细数据库。

第三阶段评审至少需要：

- 各入口占比；
- 草稿继续率；
- 草稿转项目率；
- 旧控制面活跃使用；
- 导入导出真实使用；
- 历史 URL 活跃使用；
- 新路径错误率和回退率。

## 13. 测试策略

### 13.1 确定性集成测试

1. 草稿推导过滤 Project Session 和 headless Session。
2. 草稿删除不影响 Project。
3. 保存项目使用业务名称的新目录且幂等。
4. 保存后的 REST 历史和 Socket 更新一致。
5. 根 `AGENTS.md` 权威、旧 `.agents/AGENTS.md` 回退。
6. Project 新会话共享 Workspace。
7. 任务投影不提供状态写入和 AgentConfig 控制。
8. 历史路由仍能读取同一数据。
9. Git 项目可为新会话创建独立 Worktree，并绑定仓库内对应项目子目录。
10. 非 Git 项目和 `shared_workspace` 选择共用 Project Workspace。
11. Worktree 创建失败、关联失败和移除会话时正确回滚清理。

### 13.2 用户旅程

#### 场景 A：一句话草稿

1. 用户输入“帮我写一个图书管理系统”。
2. `start-app` 完成应用和 `functional-test`。
3. 返回首页。
4. 草稿可见并可继续。

#### 场景 B：草稿保存

1. 在场景 A 的原会话同意保存。
2. 读取 `project-management`。
3. 使用业务名称的新目录创建 Project。
4. 文件哈希不变，Workspace 切换到新项目目录。
5. 原草稿变为项目，聊天连续。

#### 场景 C：项目新会话

1. Project 根存在稳定 `AGENTS.md`。
2. 用户新建对话提出一项修改。
3. 智能体获得业务边界、启动和验收方式。
4. 不重新触发新应用开始选择。

#### 场景 D：后台协作

1. 主智能体读取 `agent_board` 并委派。
2. 用户只看到任务进度。
3. 后台完成后主智能体验收。
4. 用户无需拖卡或修改状态。

#### 场景 E：项目新会话工作空间

1. Git 项目点击加号，选择独立工作区。
2. 新会话使用新 Worktree，主项目目录不变。
3. 再创建一个共用项目文件夹会话，确认其路径与 Project Workspace 相同。
4. 非 Git 项目点击加号，确认不显示 Worktree 选择且直接共用目录。
5. 删除 Worktree 会话，确认临时目录被安全清理。

#### 场景 F：兼容回归

逐一验证文件夹、Git、模板、ZIP/文件导入、项目导出再导入、历史 Project/Task/Session 和旧 URL。

### 13.3 全量命令

```bash
uv run ruff check core/src/ host/src/ server/src/ tests/
uv run pytest

cd cli
go test ./...
go vet ./...
make build

cd ../web
pnpm typecheck
pnpm lint
pnpm test
pnpm --filter @agent/web test
pnpm build
```

正式全流程必须使用 Factory V3 路径。

## 14. 安全与不变量

继续由平台保证：

- 用户、Project、Session、Task 的租户隔离；
- Workspace 和文件路径边界；
- Git 仓库与外部代码作为不可信输入；
- 后台执行沙盒和 worktree 隔离；
- Project/Session 关联事务一致性；
- 导入压缩包的路径穿越、大小和文件数限制；
- 导出时的权限与不可读文件处理；
- 服务重启后不重复委派和不丢进度；
- 发布与预览的授权边界。

Skill 不得绕过这些不变量；平台也不应为了固定工作方法增加新的业务状态机。

## 15. 建议改动范围

优先涉及：

- `web/apps/web/src/components/studio/app-dev/AppDevPage.tsx`
- 软件工厂首页拆分出的草稿/项目组件
- `web/apps/web/src/pages/AgentBoardProjectPage.tsx`
- 新的任务进度投影组件
- `host/src/blade_agent/host/orchestrator/prompt.py`
- App Dev `project-management` / `agent_board` 的少量边界修订
- `cli/internal/cmd/project.go` 与 `/projects/from-session` 的幂等/原地行为测试
- 对应 Python、Go、Web 和 E2E 测试

不应在第二阶段大量删除：

- `server/routes/agent_board.py`
- `AgentBoardPanel.tsx`
- `AgentBoardProjectPage.tsx`
- `ProjectImportExport.tsx`
- 历史 migrations 和状态字段

若实施计划以删除上述文件为主，应暂停并重新检查阶段边界。

## 16. 发布顺序

1. 先补草稿、保存、上下文和兼容回归测试。
2. 修复项目根 `AGENTS.md` 连续性。
3. 完成首页草稿/项目投影。
4. 完成保存后的前后端实时刷新。
5. 上线聊天优先项目页和任务进度投影。
6. 接入低基数观测事件。
7. 跑全量与真实 Factory V3 全流程。
8. 发布后观察新旧入口使用和错误率。
9. 形成第三阶段候选删除报告，不在本 PR 中删除。

## 17. 回滚

本阶段不做破坏性迁移。回滚应用镜像后：

- 原 Project、Task、Session 和 Workspace 仍存在；
- 历史路由和旧页面仍可读取数据；
- 新产生的根 `AGENTS.md` 只是项目文件，不影响旧版本读取其他数据；
- 新观测事件停止产生，不影响业务状态；
- 导入导出继续使用原契约。
