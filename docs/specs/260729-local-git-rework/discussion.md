# 软件工厂本地 Git 重构 —— 讨论记录

> 2026-07-29 讨论沉淀。尚未定稿，不是需求文档；确认后再拆 requirements/design/tasks。
> 远端 Git 服务（GitHub/Gitea 等）作为第二阶段，本文档只覆盖本地 Git。

## 背景现状（已核实代码）

- 平台不主动建 git：只有「从 Git 地址创建」的项目天然有 git；blank/import-local 全靠智能体自觉。
- commit 引导只有一句提示词（`app-dev/roles/default/AGENTS.md.j2:19`）；唯一硬约束是看板任务
  `submit_result` 前的 `validate_task_handoff`（必须干净 + HEAD 在任务分支）。
- 主会话（共享目录）无任何 commit 约束 → 用户长期不 commit → 无法回滚；且 dirty 会让后续
  看板任务全部降级共享目录。
- 看板任务基点写死为项目目录（`_agent_board_task_runs.py:318`），与来源会话无关。
- 共享目录任务宣称串行但无任何调度约束（bug：#1413），任务之间、任务与前台会话之间
  都是真并发，可能同时写同一文件。

## 已达成的方向

### 1. 懒建 git（方案已认可，暂缓实施，待再商讨）

不在项目创建时强制 init，改为两个确定性触发点：

- **Stop hook（turn 结束时）**：目录有文件但没 `.git` → 平台 `git init -b main` + 基线 commit；
  已有 `.git` 且 dirty → 反馈智能体「请先提交这轮修改」（deny 一次，第二次放行）。
- **看板任务派发前**：没 git 就平台先 init + 基线 commit，再派发（任务切 worktree 的前提）。

「你好」类纯聊天 turn 不产生文件，永远不触发。init 细节：设 local `user.name/email`、
生成基础 `.gitignore`。

### 2. commit 两层机制（同上，暂缓实施）

- **语义层**（用户可见的回滚点）：turn 结束 = 自然的「相对完整」边界。Stop hook 逼智能体
  在此刻自己写业务语言 commit message。主历史 commit 粒度 ≈ 对话轮次，可关联 turn_id，
  回滚 UI 对非技术用户呈现为「回到第 N 轮对话之后」。
- **快照层**（保命，不进主历史）：compaction 前、进程退出、worktree 清理等非自然边界，
  commit 到影子 ref（`refs/blade/checkpoints/...`），UI 折叠为「更细的恢复点」。
  复用 `_snapshot_dirty_worktree()` 的模式。
- 明确不做「N 次写入后自动提交」：必然切在功能中间，产出半成品 commit，快照层已覆盖
  其防丢数据的诉求。

### 3. 砍掉前台会话 worktree（已确认做）

新会话一律基于项目目录，删除：

- 选择弹窗与 `createConversationWithMode` 分支（`FactoryWorkspaceSidebar.tsx`）
- `prepare_session_worktree` / `preserve_session_worktree_changes` /
  `cleanup_session_worktree` / `is_platform_session_worktree`
- register 路由 `git_worktree` 分支、会话列表 `workspace_mode` 推导
- 死文案「发起合并申请（PR）」（Gitea 时代残留）

存量兼容：**不做**。该功能 2026-07-24 #1361 引入、UI 入口 07-27 #1387 才上线，仅 2~5 天，
无存量用户（用户已确认）。

顺带收益：「任务基点跟随来源会话分支」的错位问题自动消失——只剩项目目录一条线。

## 待定问题

### 4. 无 git 时看板任务并发控制

现状：并发无上限（#1413）。方向：

- 共享模式 run 加 per-project 串行槽（同项目同时只跑一个，排队持久可恢复）——任务之间
  可严格保证不冲突，串行下改同一文件也安全（后者看到前者完整终态）。
- 任务 vs 前台会话的互斥待选：
  - **方案 A（倾向）**：派发时来源会话 turn 在跑 → 排队等 turn 结束再启动；运行中前台
    仅界面提示，不阻塞用户。
  - **方案 B**：任务运行期间前台 `chat:send` 也排队，绝对无冲突但用户感觉卡。

### 5. 其他挂账

- 「文件变更」面板入口显性化；`has_project_repo`（=有 origin）语义在纯本地 git 下已错。
- 老版 tab 布局（`AgentBoardProjectPage.tsx` TABS 数组）疑似死代码，可删。
- `sync_repo_to_dir()`（`_agent_board_runtime.py:226`）死代码；`commit-push` 端点名不符实。
- task/session 分支只生不灭，缺合并/收口入口（远端阶段一并考虑）。
