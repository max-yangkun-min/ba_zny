# 需求文档

## 简介

为 BladeAI Studio 搭建「构建态」前端框架，包含资源管理的完整导航结构、各模块空壳页面、TypeScript 数据结构定义，以及 Vite 代理配置。目标是让团队成员能够并行开发各模块的具体前后端实现。

## 背景

当前 blade-agent web 前端是 Agent 的「运行态」界面（会话、聊天、技能测试）。PRD 定义了「构建态」界面，用于管理 Skill 依赖的各类外挂设施：数据源、工具库、知识库、外挂智能体等。

- 资源的 JSON CRUD 后端放在 skill_registry 项目（独立服务）
- 前端直接调用 skill_registry API（通过 Vite 代理）
- 本次只搭前端框架 + 数据结构定义，具体模块由团队成员各自实现

## 需求

### 需求 1 - Studio 路由与导航

**用户故事：** 作为全栈工程师，我想要一个独立的「构建态」入口和完整的 tab 导航，以便快速定位到我负责的模块进行开发

#### 验收标准

1. 系统应该提供 `/studio` 顶级路由，作为构建态入口
2. `/studio` 下应有以下子路由和对应的顶部 tab 导航：
   - `/studio/skills` — 技能
   - `/studio/tools` — 工具
   - `/studio/scenes` — 场景
   - `/studio/databases` — 数据库
   - `/studio/knowledge` — 知识库
   - `/studio/agents` — 智能体
   - `/studio/env` — 环境变量
3. 访问 `/studio` 时应该默认重定向到 `/studio/scenes`
4. 顶部导航应显示当前激活的 tab，点击可切换
5. 导航栏样式应与 PRD 参考 UI 一致（深色主题，紫色高亮当前 tab）

### 需求 2 - 通用页面布局

**用户故事：** 作为全栈工程师，我想要每个模块页面有统一的左右分栏布局骨架，以便我只需填充具体的列表项和详情内容

#### 验收标准

1. 每个模块页面应采用左右分栏布局：左侧资源列表，右侧资源详情
2. 左侧列表应包含：搜索框、新建按钮、资源卡片列表
3. 右侧详情应包含：资源名称、连接配置表单区、状态/健康信息区
4. 布局组件应可复用，各模块通过 props 或 children 自定义内容
5. 空壳页面应使用 Mock 数据填充，展示预期的 UI 效果

### 需求 3 - TypeScript 数据结构定义

**用户故事：** 作为全栈工程师，我想要明确的 TypeScript 类型定义和校验 schema，以便前后端对齐数据结构、减少联调成本

#### 验收标准

1. 应使用 Arktype 定义以下资源类型的 schema：
   - **基础结构**：所有资源共享的字段（id, name, description, tags, type, subtype, driver, config）
   - **数据源（data）**：db（MySQL/PostgreSQL）、mq（RabbitMQ）、email（IMAP/POP3）、file（S3/local/HDFS/FTP）
   - **知识库（knowledge）**：dify
   - **工具（tools）**：mcp、http（OpenAPI）
   - **外挂智能体（agent）**：mcp、http
2. 每种 subtype 的 config 应有独立的类型定义，包含该类型特有的配置字段
3. Schema 定义应导出 TypeScript 类型，供组件使用
4. 应提供各模块的 Mock 数据，符合 schema 定义

### 需求 4 - Vite 代理配置

**用户故事：** 作为全栈工程师，我想要前端开发时能透明地访问 skill_registry API，以便后续对接真实后端时无需修改前端代码

#### 验收标准

1. Vite 开发服务器应将 `/api-registry` 前缀代理到 skill_registry 服务
2. 代理目标地址应可通过环境变量配置（默认 `http://localhost:8765`）
3. 前端 API client 应基于 `/api-registry` 前缀构建请求

### 需求 5 - 各模块 Mock 页面

**用户故事：** 作为全栈工程师，我想要看到各模块的 Mock 页面效果，以便理解布局意图和交互模式，快速上手开发

#### 验收标准

1. **数据库页面**：左侧显示数据库连接列表（MySQL、PostgreSQL 各一条 mock 数据），右侧显示连接配置和健康状态
2. **工具页面**：左侧显示工具源列表（MCP、HTTP 各一条），右侧显示连接配置和已发现的工具列表
3. **知识库页面**：左侧显示知识库列表（Dify RAG 一条），右侧显示 API 配置
4. **智能体页面**：左侧显示外挂智能体列表，右侧显示连接配置
5. **环境变量页面**：键值对列表形式，支持新增/编辑/删除的 UI 骨架
6. **技能页面**：复用或扩展现有的技能列表，增加左侧边栏资源引用展示
7. **场景页面**：场景卡片网格布局（参考 PRD 设计稿），每个卡片显示场景名称、状态、包含的技能列表
