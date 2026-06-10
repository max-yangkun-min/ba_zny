# 需求文档：Solution App UI 框架

## 简介

为 Blade-OS 设计一套通用的 Solution App UI 框架，让每个 Solution 都可以作为独立应用呈现，拥有自己的定制化界面。以「智能标书」为首个实现。

框架的核心思想：
- **声明式**：通过 `ui.json` 描述列表页和创建页的个性化配置
- **固定骨架**：所有 Solution App 共享相同的三页结构（列表页 → 创建页 → 工作台），工作台布局固定为三栏（文件树 | 内容区 | 对话）
- **`.ui/state.json` 协议**：智能体通过维护 workspace 内唯一一个 JSON 文件来驱动工作台的 pipeline 进度条和重点 Meta 信息

## 关键决策

- **D-01**: `ui.json` 独立于 `solution.yaml`，放在 solution 目录下，JSON 格式（前端原生解析，无需引入 YAML parser）
- **D-02**: 所有 Solution App 共享固定的三页结构：列表页 → 创建页 → 三栏工作台。不支持自定义页面或自定义布局
- **D-03**: 智能体只维护一个文件 `.ui/state.json`（pipeline 数组 + meta KV 对象）。不需要维护多个 JSON 文件
- **D-04**: 列表页的 session 状态直接复用现有 running/idle 状态，不需要智能体额外维护
- **D-05**: FileWatcher 对 `.ui/` 目录取消隐藏过滤，使 `.ui/state.json` 的变更能触发 `workspace:files_changed` 事件
- **D-06**: 列表页复用现有 session 列表机制，通过 `solution_id` 过滤，不新增独立路由
- **D-07**: 新增 `solution-app` layout type，所有使用 `ui.json` 的 Solution 统一走这个 layout
- **D-08**: 所有新增 UI 组件必须同时支持 light/dark 两种主题，使用 CSS 变量（`hsl(var(--...))` 和 Tailwind 的 `dark:` 前缀）

## 需求

### 需求 1 — `ui.json` 配置文件

**用户故事：** 作为 Solution 开发者，我想要通过一个 JSON 配置文件声明列表页和创建页的个性化内容，以便不写前端代码就能定制 Solution 的外观。

#### 验收标准

1. 系统应该在 solution 目录下加载 `ui.json` 文件，与 `solution.yaml` 同级
2. 如果 `ui.json` 不存在，系统应该使用 `solution.yaml` 中现有的配置正常工作（向后兼容）
3. `ui.json` 应该包含以下顶层字段：
   - `branding`：Solution App 的品牌信息（名称、副标题、图标文字、图标颜色）
   - `list`：列表页配置（页面标题、创建按钮文案、卡片中引用 `.ui/state.json` 的 meta 字段映射）
   - `create`：创建页配置（页面标题、描述、提交按钮文案、表单区块定义）
4. `ui.json` 配置应该通过后端 API 序列化到前端（复用 `solution.data` 字段或新增专用字段）

### 需求 2 — `.ui/state.json` 文件协议

**用户故事：** 作为智能体开发者，我想要通过一个简单的 JSON 文件向用户展示当前任务的进度和关键信息，以便用户在工作台一眼就能了解状态。

#### 验收标准

1. `.ui/state.json` 放在 session 的 workspace 根目录下
2. 文件结构固定为两个字段：
   - `pipeline`: 步骤数组，每个步骤包含 `id`、`label`、`status`（done / active / pending / error）
   - `meta`: KV 对象，每个 key 对应一个展示字段，值为 `{label, value, color?}`
3. 当智能体通过 `write_file` 写入或更新 `.ui/state.json` 时，FileWatcher 应该检测到变更并通过 `workspace:files_changed` 通知前端
4. 前端收到通知后应该重新读取 `.ui/state.json` 并更新 pipeline 进度条和 meta 信息区域
5. 如果 `.ui/state.json` 不存在或解析失败，前端应该隐藏 pipeline 和 meta 区域（不报错）

### 需求 3 — 工作台三栏布局

**用户故事：** 作为用户，我想要在工作台页面同时看到项目文件、文件预览和对话，以便高效地与智能体协作完成任务。

#### 验收标准

1. 新增 `solution-app` layout type
2. 工作台布局固定为三栏：
   - 左栏（~224px 固定）：workspace 文件树（复用现有 FileTree 组件）
   - 中栏（自适应）：顶部为 pipeline + meta 横向并排，下方为文件预览（复用现有 PreviewPanel）
   - 右栏（~320px 固定）：对话区域（复用现有 ChatView + ChatInput）
3. 顶部 header 应该展示：
   - Solution 品牌信息（图标 + 名称，来自 `ui.json` 的 `branding`）
   - 返回列表的箭头
   - Session intent 作为标题
   - 运行状态 badge（running/idle）
   - 操作按钮（如「下载」，后续扩展）
4. Pipeline 和 meta 横向并排，各占 50% 宽度，中间用竖线分隔
5. Pipeline 使用大圆圈（28px）连接线样式，支持 done（绿色勾）/ active（黄色脉冲）/ pending（灰色）/ error（红色叉）四种状态
6. 点击文件树中的文件时，中栏的文件预览应该切换到对应文件
7. 所有 UI 元素（header、pipeline、meta、文件树、对话区域）必须适配 light 和 dark 两种主题

### 需求 4 — 列表页

**用户故事：** 作为用户，我想要看到该 Solution 下所有历史项目的列表，以便快速找到和管理之前的项目。

#### 验收标准

1. 列表页路由为 `/sol/:solutionId`（无 sessionId 时展示列表）
2. 列表页应该只展示 `solution_id` 匹配的 session，按更新时间倒序
3. 顶部 header 展示 Solution 品牌信息、搜索框、新建按钮
4. 每个 session 卡片展示：
   - session intent 作为标题
   - 运行状态 badge
   - 更新时间
   - `.ui/state.json` 中的 meta 数据（如果可用，通过 `ui.json` 的 `list.card` 映射配置决定展示哪些字段）
5. 点击卡片应该导航到 `/sol/:solutionId/sess/:sessionId`（进入工作台）
6. 点击新建按钮应该导航到创建页

### 需求 5 — 创建页

**用户故事：** 作为用户，我想要通过一个简洁的表单上传材料并描述任务，以便快速启动一个新项目。

#### 验收标准

1. 创建页路由为 `/sol/:solutionId/new`
2. 创建页应该根据 `ui.json` 的 `create` 配置渲染表单
3. 支持的表单字段类型：
   - `textarea`：多行文本输入（用于任务描述 / intent）
   - `file-upload`：文件上传区域，支持拖拽，可配置文件类型限制和材料分类提示
4. 提交后应该：
   - 创建新 session（`solution_id` = 当前 solution）
   - 将 textarea 内容作为 session intent
   - 将上传的文件存入 session workspace
   - 导航到工作台页面 `/sol/:solutionId/sess/:sessionId`
   - 自动发送 initial_message（如果 solution 配置了的话）

### 需求 6 — FileWatcher 对 `.ui/` 的支持

**用户故事：** 作为前端开发者，我需要 `.ui/state.json` 的变更能够触发实时通知，以便工作台的 pipeline 和 meta 能及时更新。

#### 验收标准

1. FileWatcher 的过滤逻辑应该对 `.ui/` 目录做特殊处理：`.ui/` 目录及其内容应该被纳入监控
2. 其他以 `.` 开头的隐藏文件/目录的过滤行为不变
3. `workspace:files_changed` 事件中应该包含具体的 `file_path`（如 `.ui/state.json`），以便前端精确刷新
4. 前端文件树（FileTree）仍然不显示 `.ui/` 目录（它是内部协议文件，不应对用户可见）

### 需求 7 — 智能标书 Solution 接入

**用户故事：** 作为第一个 Solution App，智能标书需要完整配置 `solution.yaml` + `ui.json`，作为框架的参考实现。

#### 验收标准

1. 在 `host/src/blade_agent/host/solutions/builtin/` 下创建 `smart_bid` solution 目录
2. `solution.yaml` 配置：`layout_type: solution-app`，包含角色定义
3. `ui.json` 配置列表页和创建页的个性化内容（参考 HTML prototype）
4. 角色的 `AGENTS.md.j2` 提示词中应该包含 `.ui/state.json` 协议的说明，指导智能体如何维护 pipeline 和 meta
5. Pipeline 步骤参考：资料准备 → 招标解读 → 模板拆分 → 资质识别 → 智能填写 → 人工确认 → 生成交付
