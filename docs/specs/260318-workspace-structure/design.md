# 技术设计

## 架构概览

引入 `sessionDir` 概念，将 workspace 分为全局层和会话层：

```
workspace/                          ← AgentManager.workspace（不变）
├── .blade/
│   └── memory/
│       └── {userId}/               ← 全局记忆，跨会话共享
│           ├── MEMORY.md
│           └── <topic>.md
└── {sessionId}/                    ← AgentManager.sessionDir（新增）
    ├── plan.yaml
    ├── .sessions.db
    ├── .background/
    │   └── {taskId}/
    └── {childAgentId}/
        ├── task_plan.md
        ├── progress.md
        ├── findings.md
        ├── result.md
        └── artifacts/
```

## 需要修改的文件

### 1. `agent-manager.ts` — 核心改动

- 新增 `readonly sessionDir: string` 属性，值为 `join(workspace, sessionId)`
- `userId` 默认值从 `"default"` 改为 `"default_user"`
- `#memoryDir()` 改为 `join(this.workspace, ".blade", "memory", this.userId)`
- `#prepareRootWorkspace()` 改为创建 `sessionDir`（而非 workspace 根目录），同时确保 `.blade/memory/` 目录存在
- `createRootSession()` 中 root agent 的 `workDir` 从 `this.workspace` 改为 `this.sessionDir`
- `#resolveChildWorkDir()` / `#resolveWorkspacePath()` 基准路径从 `this.workspace` 改为 `this.sessionDir`
- `startBackground()` 中 `.background` 路径从 `this.workspace` 改为 `this.sessionDir`
- `#prepareChildWorkspace()` 增加 `task_plan.md` 模板文件预创建

### 2. `prompts.ts` — 提示词更新

- root agent prompt 中 `{workspace}` 占位符含义不变（传入的是 sessionDir）
- child agent prompt 增加 `task_plan.md` 的说明段落

### 3. `plan-mode.ts` — plan.yaml 路径

- `createPlanModeExtension` 的 `options.workspace` 语义改为 sessionDir（调用方传入 sessionDir）

### 4. `index.ts` — 入口适配

- `createPlanModeExtension({ workspace })` 改为传入 `manager.sessionDir`
- `renderMemory()` 中手动拼接的 `.memory` 路径改为 `.blade/memory`

### 5. `pi-prototype/.gitignore` — 新建

- 添加 `workspace/` 条目

## 测试策略

- 构建后手动运行 `pnpm start`，验证 workspace 目录结构
- 确认 `.blade/memory/default_user/` 被创建
- 确认 session 文件落在 `workspace/{sessionId}/` 下
- 确认子智能体目录包含 `task_plan.md`
