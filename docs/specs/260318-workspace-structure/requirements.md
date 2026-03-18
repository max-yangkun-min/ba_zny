# 需求文档

## 简介

重构 pi-prototype 的 workspace 目录结构，实现会话隔离和全局记忆统一管理。当前存在的问题：
1. `.memory` 路径命名不清晰，且与会话文件混在 workspace 根目录
2. 子智能体缺少 `task_plan.md` 任务拆分文件
3. `pi-prototype/workspace` 未被 `.gitignore` 忽略
4. 不同会话的文件（plan.yaml、子智能体目录等）全部堆在 workspace 根目录，无法隔离

## 需求

### 需求 1 - Workspace 目录结构重组

**用户故事：** 作为开发者，我想要 workspace 目录结构清晰分层，以便区分全局数据和会话数据

#### 验收标准

1. workspace 目录结构应为：
   ```
   workspace/
   ├── .blade/
   │   └── memory/
   │       └── {user_id}/
   │           ├── MEMORY.md
   │           └── <topic>.md
   └── {SESSION_ID}/
       ├── plan.yaml
       ├── .sessions.db
       ├── {child_agent_id}/
       │   ├── task_plan.md
       │   ├── progress.md
       │   ├── findings.md
       │   ├── result.md
       │   └── artifacts/
       └── .background/
           └── {task_id}/
   ```
2. 当 TUI 没有提供 user_id 时，系统应使用 `"default_user"` 作为默认值
3. 每次创建新会话时，系统应在 `workspace/{SESSION_ID}/` 下创建独立目录
4. `.blade/memory/` 目录应跨会话共享，不随会话创建/销毁

### 需求 2 - 子智能体任务拆分文件

**用户故事：** 作为开发者，我想要子智能体在开始工作时生成 `task_plan.md`，以便追踪其任务拆分和执行进度

#### 验收标准

1. 当子智能体工作目录被创建时，系统应预创建 `task_plan.md` 模板文件
2. 子智能体的系统提示词应要求其在开始工作前先填写 `task_plan.md`

### 需求 3 - pi-prototype gitignore

**用户故事：** 作为开发者，我想要 `pi-prototype/workspace/` 被 git 忽略，以便不会意外提交运行时产生的文件

#### 验收标准

1. `pi-prototype/` 目录下应有 `.gitignore` 文件，包含 `workspace/` 条目
