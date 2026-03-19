# 需求文档：Pi Prototype Server 层

## 简介

为 Pi Prototype（TypeScript 多智能体实现）构建 Hono + Node.js 的 HTTP/WebSocket Server 层，使其能完全替代现有 Python Server（FastAPI + Socket.IO），让现有 Web 前端零改动切换后端。

## 背景

当前架构中，Web 前端通过 REST API + Socket.IO 与 Python Server 通信，Python Server 再调用 Python Core（Engine）驱动智能体。Pi Prototype 是用 TypeScript 重写的智能体实现（基于 pi-mono），目前仅支持 CLI 交互。本需求的目标是为 Pi Prototype 补上 Server 层，使前端可以直接连接它。

## 需求

### 需求 1 - REST API 兼容

**用户故事：** 作为前端开发者，我希望 Pi Server 提供与 Python Server 相同的 REST API，以便前端零改动切换后端。

#### 验收标准

1. Pi Server 应该提供 `POST /api/auth/register`、`POST /api/auth/login`、`GET /api/auth/me` 端点，行为与 Python Server 一致
2. Pi Server 应该提供 `GET /api/sessions`、`POST /api/sessions`、`GET /api/sessions/{id}`、`DELETE /api/sessions/{id}` 端点
3. Pi Server 应该提供 `GET /api/sessions/{id}/messages` 端点，返回与 Python Server 格式一致的 ChatMessage 数组
4. Pi Server 应该提供 `GET /api/skills`、`GET /api/skills/{name}` 端点，从 Skill Registry 获取数据
5. 当请求缺少或携带无效 JWT token 时，Pi Server 应该返回 401 状态码
6. `GET /api/sessions/{id}/tasks` 应该返回空数组（暂不对接 Task 系统）
7. `GET /api/sessions/{id}/background-tasks` 应该返回 Pi Prototype 的后台任务列表

### 需求 2 - Socket.IO 事件流兼容

**用户故事：** 作为前端用户，我希望在 Web 界面上看到与 Python Server 完全一致的实时交互体验（流式输出、工具调用、状态更新）。

#### 验收标准

1. Pi Server 应该支持 Socket.IO 连接，在 `auth` 回调中验证 JWT token
2. 当客户端发送 `session:subscribe` 时，Pi Server 应该将该客户端加入对应 session 的 room
3. 当客户端发送 `chat:send` 时，Pi Server 应该调用 AgentManager 启动智能体对话
4. 当 LLM 流式输出文本 token 时，Pi Server 应该发送 `llm:content:delta` 事件，payload 为 `{ content: string, session_id: string }`
5. 当 LLM 流式输出推理 token 时，Pi Server 应该发送 `llm:thinking:delta` 事件
6. 当 LLM 产生 tool call 时，Pi Server 应该发送 `llm:tool_call:created` 事件，payload 包含 `{ id, index, function: { name, arguments } }`
7. 当工具执行完成时，Pi Server 应该发送 `tool:result:done` 事件，payload 包含 `{ tool_call_id, function: { name }, content }`
8. 当 LLM 回合完成时，Pi Server 应该发送 `llm:response:done` 事件，payload 包含完整的 assistant message
9. 当智能体对话结束时，Pi Server 应该发送 `chat:end` 事件
10. 当客户端发送 `chat:stop` 时，Pi Server 应该中止当前运行的智能体
11. Pi Server 应该发送 `session:status` 事件，反映会话状态变化（created/running/completed/failed/interrupted）
12. 当 `chat:send` 携带 `mode: "planning"` 时，Pi Server 应该在规划模式下运行智能体
13. Pi Server 应该发送 `planning:enter` 和 `planning:exit` 事件，反映规划模式切换

### 需求 3 - 会话管理

**用户故事：** 作为用户，我希望能创建、切换、删除会话，并在重新加载页面后恢复之前的对话历史。

#### 验收标准

1. 当用户创建新会话时，Pi Server 应该创建新的 AgentManager 实例和对应的工作目录
2. 当用户加载会话历史时，Pi Server 应该将 pi-mono 的消息格式转换为前端期望的 ChatMessage 格式
3. 流式输出产生的事件序列与历史加载产生的消息列表应该在渲染结果上一致（流式/历史一致性）
4. 当用户删除会话时，Pi Server 应该清理对应的 AgentManager 和工作目录

### 需求 4 - 认证系统

**用户故事：** 作为用户，我希望通过用户名密码注册和登录，与 Python Server 的认证体验一致。

#### 验收标准

1. Pi Server 应该使用与 Python Server 相同的 JWT token 格式和签名算法
2. 用户数据应该持久化存储（SQLite 或文件）
3. 密码应该使用 bcrypt 或等效算法哈希存储
4. JWT token 应该包含 `user_id` 和 `username` 字段

### 需求 5 - 双入口模式

**用户故事：** 作为开发者，我希望 Pi Prototype 同时支持 CLI 交互和 Server 模式，方便不同场景使用。

#### 验收标准

1. 现有 CLI 入口（`node dist/index.js`）应该保持不变，不受 Server 代码影响
2. 应该新增 Server 入口（如 `node dist/server.js`），启动 HTTP + Socket.IO 服务
3. 两种模式应该共享 AgentManager、Extension、SkillClient 等核心模块

### 需求 6 - 运行时事件

**用户故事：** 作为前端用户，我希望在界面上看到智能体运行时的状态信息（子智能体活动、上下文压缩等）。

#### 验收标准

1. 当子智能体启动时，Pi Server 应该发送 `skill:start` 事件
2. 当新一轮 LLM 调用开始时，Pi Server 应该发送 `loop:turn` 事件
3. 当上下文压缩触发时，Pi Server 应该发送 `system:compaction:start` 和 `system:compaction:end` 事件
4. 当后台任务启动/完成时，Pi Server 应该发送 `bg:started` 和 `bg:tasks_completed` 事件

### 需求 7 - 文件服务

**用户故事：** 作为前端用户，我希望能在界面上预览智能体读取或生成的文件内容（文本、图片、PDF 等）。

#### 验收标准

1. Pi Server 应该提供 `GET /api/sessions/{id}/files/{path}` 端点
2. 当请求文本文件时，应该返回 `text/plain` 内容
3. 当请求图片文件时，应该返回对应 MIME 类型的二进制内容
4. 当请求 PDF 文件时，应该返回 `application/pdf` 内容
5. 文件路径应该限制在会话工作目录内，防止路径遍历攻击
6. 当文件不存在时，应该返回 404 状态码

## 非需求（明确不做）

- **Task 系统对接**：前端 Task 面板留空，`/api/sessions/{id}/tasks` 返回空数组
- **Artifact 事件**：`artifact:created/updated` 暂不实现
- **Checkpoint/Rewind**：暂不实现
- **多用户并发部署**：初期仅支持本地开发，架构上不限制但不作为验收目标
