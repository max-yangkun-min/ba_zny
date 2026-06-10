# 技术设计：Solution App UI 框架

## 架构概览

```
ui.json (声明式配置)
  ↓ 加载
SolutionManifest.ui_config (后端)
  ↓ 序列化
session.solution.ui_config (前端 API)
  ↓ 消费
SolutionAppLayout (新 layout 组件)
  ├── SolutionAppHeader (品牌 + 导航)
  ├── SolutionAppList (列表页)
  ├── SolutionAppCreate (创建页)
  └── SolutionAppWorkspace (三栏工作台)
        ├── FileTree (复用)
        ├── PipelineBar + MetaPanel (新)
        ├── PreviewPanel (复用)
        └── ChatView + ChatInput (复用)

.ui/state.json (workspace 内)
  ↓ FileWatcher 检测变更
  ↓ workspace:files_changed 事件
  ↓ 前端 React Query 刷新
PipelineBar + MetaPanel 更新
```

## 后端改动

### 1. `ui.json` 加载（host 层）

**文件**: `host/src/blade_agent/host/solutions/manifest.py`

在 `load_manifest()` 中新增：加载 solution 目录下的 `ui.json`，解析后存入 `SolutionManifest.ui_config: dict | None`。

**文件**: `host/src/blade_agent/host/solutions/model.py`

`SolutionManifest` 新增字段：
```python
ui_config: dict[str, Any] | None = None  # ui.json 的原始内容
```

验证逻辑：
- `ui.json` 不存在时 `ui_config = None`，不影响现有 Solution
- 存在时做基本 schema 检查（必须有 `branding` 字段）
- `layout_type` 必须为 `solution-app`（如果配了 `ui.json` 但 layout_type 不是 `solution-app`，启动时 warning）

### 2. `ui_config` 序列化到前端

**文件**: `server/src/blade_agent/server/routes/sessions_helpers.py`

在 `_solution_to_manifest_subset()` 中新增 `ui_config` 字段：
```python
result["ui_config"] = solution.ui_config  # None 时前端忽略
```

前端已有 `GET /api/solutions/{solutionId}/files/ui.json` 可以读取原始文件，但通过 session detail 直接下发更高效（少一次请求）。

### 3. Session 列表支持 `solution_id` 过滤

**文件**: `server/src/blade_agent/server/routes/sessions.py`

`list_sessions()` 新增 query 参数：
```python
solution_id: str | None = Query(None)
```

**文件**: `host/src/blade_agent/host/sessions/_index.py`

`SessionIndex.list_sessions()` 新增 `solution_id` 过滤（SQLite WHERE 条件）。

### 4. FileWatcher 支持 `.ui/` 目录

**文件**: `host/src/blade_agent/host/workspace/file_watcher.py`

修改 `_take_snapshot()` 中的过滤逻辑：

当前逻辑跳过所有以 `.` 开头的目录/文件。改为：`.ui` 目录例外，纳入监控。

```python
# 伪代码
if entry.name.startswith(".") and entry.name != ".ui":
    continue  # 跳过其他隐藏文件
```

同时确保 `workspace:files_changed` 事件 payload 中包含 `file_path`（当前已支持）。

### 5. `solution-app` layout type 注册

**文件**: `host/src/blade_agent/host/solutions/manifest.py`

`ALLOWED_LAYOUT_TYPES` 新增 `"solution-app"`。

### 6. Session 列表中批量读取 `.ui/state.json`

列表页需要展示每个 session 的 meta 信息。两种方案：

**方案 A（选用）：前端按需读取**
- 列表页渲染卡片后，每个卡片组件独立请求 `GET /api/sessions/{id}/files/.ui/state.json`
- 用 React Query 的 `staleTime` 缓存，避免频繁请求
- 优点：无后端改动，渐进加载
- 缺点：N 个 session = N 次请求

**方案 B：后端批量返回**（复杂度高，后续优化）

## 前端改动

### 1. 类型定义

**文件**: `web/packages/agent-kit/src/react/types/solution.ts`

```typescript
// LayoutType 枚举新增
SolutionApp = "solution-app"
```

**文件**: `web/packages/agent-kit/src/react/schemas/` 新建 `solution-app.ts`

```typescript
// ui.json 的 TypeScript 类型
interface SolutionAppUiConfig {
  branding: {
    name: string
    subtitle?: string
    icon_text: string         // 图标中的文字，如 "标"
    icon_gradient?: string    // Tailwind gradient class
  }
  list: {
    title: string
    create_button: string
    card?: {
      subtitle?: string       // meta 字段引用，如 "$.meta.buyer"
      stats?: Array<{
        label: string
        value: string         // meta 字段引用
        color?: string
      }>
    }
  }
  create: {
    title: string
    description?: string
    submit_button: string
    sections: Array<{
      id: string
      title: string
      description?: string
      fields: Array<TextareaField | FileUploadField>
    }>
  }
}

// .ui/state.json 的类型
interface SolutionAppState {
  pipeline: Array<{
    id: string
    label: string
    status: "done" | "active" | "pending" | "error"
  }>
  meta: Record<string, {
    label: string
    value: string
    color?: string    // Tailwind 色名，如 "red", "amber"
  }>
}
```

### 2. API 层

**文件**: `web/packages/agent-kit/src/client/resources/sessions.ts`

`listSessions()` / `listSessionsPaginated()` 新增 `solution_id` 参数。

新增 hook：
```typescript
// 读取 .ui/state.json
function useSolutionAppState(sessionId: string): SolutionAppState | null
```

实现：用 `useQuery` 请求 `GET /api/sessions/{sessionId}/files/.ui/state.json`，`staleTime: 10s`。监听 `workspace:files_changed` 事件时精确匹配 `file_path === ".ui/state.json"` 来 invalidate。

### 3. 路由

**文件**: `web/apps/web/src/App.tsx`

新增路由或复用现有：
- `/sol/:solutionId` — 当无 sessionId 时，SolutionShell 内部判断展示列表页
- `/sol/:solutionId/new` — 创建页
- `/sol/:solutionId/sess/:sessionId` — 工作台（已有路由）

**文件**: `web/apps/web/src/layouts/SolutionShell.tsx`

当 `layoutType === LayoutType.SolutionApp` 时路由到新的 `SolutionAppLayout`。

### 4. 新增布局组件

**目录**: `web/apps/web/src/layouts/solution-app/`

```
solution-app/
├── SolutionAppLayout.tsx          # 顶层路由（列表/创建/工作台）
├── SolutionAppHeader.tsx          # 品牌 header
├── SolutionAppList.tsx            # 列表页
├── SolutionAppCreate.tsx          # 创建页
├── SolutionAppWorkspace.tsx       # 三栏工作台
├── PipelineBar.tsx                # Pipeline 进度条组件
├── MetaPanel.tsx                  # KV Meta 信息面板
└── hooks.ts                       # useSolutionAppState 等 hooks
```

#### SolutionAppLayout.tsx

顶层容器，根据 URL 参数决定展示哪个子页面：
- 有 `sessionId` → 工作台
- URL 以 `/new` 结尾 → 创建页
- 否则 → 列表页

从 `session.solution.ui_config` 获取配置，通过 React Context 向下传递。

#### SolutionAppHeader.tsx

固定顶部 header，高度 56px（`h-14`），包含：
- 品牌图标 + 名称（来自 `ui_config.branding`）
- 分隔线
- 页面标题（列表页 / 创建页 / session intent）
- 右侧操作区

Dark mode: 使用 `bg-background border-border text-foreground`。

#### SolutionAppWorkspace.tsx

三栏布局，核心结构：
```tsx
<div className="flex h-screen flex-col">
  <SolutionAppHeader ... />
  <div className="flex flex-1 overflow-hidden">
    {/* 左栏：文件树 */}
    <div className="w-56 shrink-0 border-r border-border overflow-y-auto">
      <FileTree sessionId={sessionId} />
    </div>
    {/* 中栏：pipeline + meta + preview */}
    <div className="flex flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 border-b border-border px-6 py-3">
        <PipelineBar steps={state?.pipeline} className="w-1/2 pr-6" />
        <MetaPanel entries={state?.meta} className="w-1/2 border-l border-border pl-6" />
      </div>
      <div className="flex-1 overflow-y-auto p-6">
        <PreviewPanel ... />
      </div>
    </div>
    {/* 右栏：对话 */}
    <div className="w-80 shrink-0 border-l border-border">
      <ChatView ... />
      <ChatInput ... />
    </div>
  </div>
</div>
```

#### PipelineBar.tsx

横向步骤条。每个步骤渲染为：
- 大圆圈（`w-7 h-7 rounded-full`）+ 状态图标
- 连接线（`h-0.5 flex-1 min-w-2`）
- 底部 label

状态对应的样式：
| 状态 | 圆圈背景 | 图标 | 连接线 |
|------|---------|------|--------|
| done | `bg-emerald-100 dark:bg-emerald-900/30` | 绿色勾 | `bg-emerald-400` |
| active | `bg-amber-100 dark:bg-amber-900/30 animate-pulse` | 黄色感叹 | `bg-border` |
| pending | `bg-muted` | 灰色文档图标 | `bg-border` |
| error | `bg-red-100 dark:bg-red-900/30` | 红色叉 | `bg-red-400` |

#### MetaPanel.tsx

KV 展示面板。遍历 `state.meta` 渲染行：
```tsx
<div className="flex items-center gap-2">
  <span className="w-16 text-right text-muted-foreground">{entry.label}</span>
  <span className={cn("font-medium", colorClass)}>{entry.value}</span>
</div>
```

`color` 字段映射：`red` → `text-red-600 dark:text-red-400`，`amber` → `text-amber-600 dark:text-amber-400`，默认 → `text-foreground`。

#### SolutionAppList.tsx

调用 `sessionsApi.listSessionsPaginated({ solution_id })` 获取列表。每个 session 渲染为卡片，卡片内部用 `useSolutionAppState(sessionId)` 异步加载 meta 信息。

卡片结构参考 HTML prototype 的 `bid-list.html`：标题、状态 badge、meta stats、时间。

#### SolutionAppCreate.tsx

根据 `ui_config.create.sections` 渲染表单。提交时：
1. `sessionsApi.createSession({ solution_id, intent: textareaValue })`
2. 对每个上传文件调 `sessionsApi.uploadFiles(sessionId, files)`
3. 导航到 `/sol/${solutionId}/sess/${sessionId}`

### 5. workspace:files_changed 精确刷新

**文件**: `web/packages/agent-kit/src/react/sockets/event-bridge.ts`

当前 `workspace:files_changed` 已携带 `file_path`。前端 `useSolutionAppState` hook 监听该事件，当 `file_path === ".ui/state.json"` 时 invalidate 对应 query。

### 6. 前端文件树不显示 `.ui/`

**文件**: `server/src/blade_agent/server/routes/sessions.py`

`_should_hide_workspace_entry()` 已经隐藏 `.` 开头的目录。`.ui/` 对文件树不可见但通过 files API 可读 —— 这正是我们需要的行为，无需修改。

## 智能标书 Solution 配置

### solution.yaml

```yaml
id: smart_bid
name: 智能标书
manifest_version: 3
version: 0.1.0
description: 根据招标文件自动生成投标文件
layout_type: solution-app
initial_mode: executing
skill_tools_enabled: true
roles:
  - default
```

### ui.json

```json
{
  "branding": {
    "name": "智能标书",
    "subtitle": "Smart Bid Assistant",
    "icon_text": "标",
    "icon_gradient": "from-blue-500 to-indigo-600"
  },
  "list": {
    "title": "标书项目",
    "create_button": "新建标书项目",
    "card": {
      "subtitle": "$.meta.buyer",
      "stats": [
        { "label": "已填字段", "value": "$.meta.filled_count" },
        { "label": "待确认", "value": "$.meta.pending_count", "color": "amber" },
        { "label": "附件", "value": "$.meta.attachment_progress" }
      ]
    }
  },
  "create": {
    "title": "创建标书项目",
    "description": "说明你要做什么，并上传相关材料",
    "submit_button": "创建标书项目",
    "sections": [
      {
        "id": "intent",
        "title": "你要做什么？",
        "description": "用一句话描述这次标书任务即可。",
        "fields": [
          {
            "id": "description",
            "kind": "textarea",
            "label": "任务描述",
            "placeholder": "例如：请根据我上传的招标文件和公司资质材料，自动拆分投标文件模板..."
          }
        ]
      },
      {
        "id": "upload",
        "title": "上传项目材料",
        "description": "可以一次上传多个文件。招标文件是必需材料，其他材料按实际情况提供。",
        "fields": [
          {
            "id": "files",
            "kind": "file-upload",
            "accept": [".docx", ".doc", ".pdf", ".jpg", ".png", ".zip"],
            "categories": [
              { "label": "招标文件", "description": "招标公告、招标文件、采购文件、答疑文件", "color": "blue" },
              { "label": "公司资质", "description": "营业执照、资质证书、安全生产许可证、开户信息、身份证件", "color": "amber" },
              { "label": "参考文件", "description": "历史投标文件、已填写模板、公司常用介绍和人员资料", "color": "purple" }
            ]
          }
        ]
      }
    ]
  }
}
```

### .ui/state.json 示例

```json
{
  "pipeline": [
    { "id": "prepare", "label": "资料准备", "status": "done" },
    { "id": "analyze", "label": "招标解读", "status": "done" },
    { "id": "split", "label": "模板拆分", "status": "done" },
    { "id": "identify", "label": "资质识别", "status": "done" },
    { "id": "fill", "label": "智能填写", "status": "done" },
    { "id": "confirm", "label": "人工确认", "status": "active" },
    { "id": "deliver", "label": "生成交付", "status": "pending" }
  ],
  "meta": {
    "buyer": { "label": "采购人", "value": "闽南示范城市建设投资有限公司" },
    "deadline": { "label": "截止时间", "value": "2026-06-15 10:00", "color": "red" },
    "filled": { "label": "已填字段", "value": "79/82" },
    "pending": { "label": "待确认", "value": "3 项", "color": "amber" }
  }
}
```

### AGENTS.md.j2 中的 `.ui/state.json` 协议说明

提示词中需要包含：
1. `.ui/state.json` 的文件结构说明
2. 何时更新（每完成一个 pipeline 步骤时）
3. pipeline status 的含义
4. meta 字段的约定

## 测试策略

1. **后端单元测试**：
   - `ui.json` 加载和验证
   - session list 的 `solution_id` 过滤
   - FileWatcher 对 `.ui/` 的监控

2. **前端组件测试**：
   - PipelineBar 四种状态渲染
   - MetaPanel 颜色映射
   - SolutionAppList 空列表和正常列表
   - SolutionAppCreate 表单提交流程

3. **集成测试**：
   - 创建 smart_bid session → 验证 layout_type 为 solution-app
   - 写入 `.ui/state.json` → 验证前端收到通知并更新
   - dark/light 主题切换后 UI 元素颜色正确

## 安全考虑

- `.ui/state.json` 是智能体写入的文件，前端渲染时不应执行其中的任何内容（纯数据展示）
- `ui.json` 中的 `icon_gradient` 字段直接作为 className 注入，需要在前端做白名单校验（只允许 Tailwind gradient class）
- 列表 API 的 `solution_id` 过滤仍然受 `user_id` 权限约束
