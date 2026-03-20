# 需求文档

## 简介

将现有 Web 前端（React 19 + Vite）从 Python Server 后端切换到 Pi-Prototype TypeScript Server（Hono + Socket.IO）后端。TS Server 的核心事件流、REST API、端口配置、文件服务端点均已实现。需要补齐 TS Bridge 中缺失的 artifact 事件和 task 静态映射，确保前端无需感知后端差异即可正常运行。

## 需求

### 需求 1 - TS Bridge 补齐 Artifact 事件

**用户故事：** 作为前端用户，我希望在 pi-prototype 后端下，当智能体创建或编辑文件时，右侧 Artifact 预览面板能实时展示文件内容，和 Python 后端体验一致。

#### 验收标准

1. 当智能体调用 Write 工具创建文件时，TS bridge 应该发出 `artifact:created` 事件，payload 包含 `{ file_path, content_type, title, content }`
2. 当智能体调用 Edit 工具编辑文件时，TS bridge 应该发出 `artifact:updated` 事件，payload 包含 `{ file_path, content_type, title, content, old_string, new_string }`
3. `content_type` 应根据文件扩展名推断：`.md` → `"markdown"`，`.html` → `"html"`，图片类 → `"image"`，`.pdf` → `"pdf"`，其余 → `"file"`

### 需求 2 - Plan.yaml 静态映射到 Task（简化版）

**用户故事：** 作为前端用户，我希望在 pi-prototype 后端下，Task 面板能展示规划产生的任务列表。

#### 验收标准

1. 当规划模式退出时，TS Server 应读取 plan.yaml 并发出 `task:synced` 事件，payload 包含 `{ tasks: [...] }`
2. Task 对象格式应与前端 TaskStore 期望一致：`{ id, goal, status, number, ... }`
3. 任务状态暂不追踪更新（后端无 TaskManager），所有任务固定为 `"pending"` 状态
