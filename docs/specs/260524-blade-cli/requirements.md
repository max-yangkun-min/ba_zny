# 需求文档：Blade CLI v1（试点：记忆机制）

## 简介

为 Blade Agent 系统提供一个 agent-friendly 的命令行工具 `blade`，承接低频但需要与系统交互的操作。v1 试点范围：**记忆机制**——让智能体在沙盒里通过 CLI 完成记忆的搜索、列举、读取、写入，替代当前提示词驱动的 Memory Manager Agent 工具调用路径。

为支撑 CLI 在沙盒中开箱可用，配套改造 API Token 机制：
- Token 改为明文存储，列表 API 直接返回原文（不再一次性显示）
- 新用户注册时自动生成一个"系统自动创建"的 Token
- 会话启动时检查并补建（兼容存量用户）
- 沙盒 runtime_env 自动注入 `BLADE_API_URL` + `BLADE_API_TOKEN`（取该用户排名第一的 active token）

CLI 设计哲学参考 `~/Downloads/cli-design-gh.md`：resource 路径承接长尾、命令承接高层意图、默认语义化输出、`--json`/`--jq` 控制 token 噪音。

## 关键决策

- **D-01 命令语法**：纯 noun-verb（`blade memory search/list/get/write`）。**不**采用 gh 的 resource 路径，因为 gh 路径的可读性来自"模型见过 GitHub REST 文档"，而我们的 API 是私有的、模型没见过，硬套 resource 路径反而增加学习成本
- **D-02 通信方式**：CLI 走 REST，复用 `/api/memories/*` 与 API Token 鉴权。不直连 SQLite
- **D-03 Token 存储**：`user_api_keys` 表新增 `plaintext` 字段保存完整 token；list/get API 直接返回明文；保留 hash 字段不动，鉴权中间件继续走 hash 校验
- **D-04 自动 Token**：
  - 新用户注册流程末尾创建一个 `name="系统自动创建"` 的 token
  - Session 启动时若用户无任何 active token，则补建一个同名 token（兼容存量）
  - 沙盒注入时**不按名称匹配**，直接取该用户 `revoked_at IS NULL` 中 `created_at` 最早的一条
- **D-05 v1 范围**：仅 memory 域，仅 4 个动作：`search` / `list` / `get` / `write`（含 add/replace/append 与 supersede 语义）。disable/delete/update 等不在 v1
- **D-08 文档分发**：CLI 用法作为 skill 注册（`skills/blade-cli/SKILL.md`），智能体语义搜索"记忆/memory"时召回；系统提示词只加一行高频"添加记忆"示例，不写完整命令矩阵
- **D-06 输出格式**：默认语义化文本（`key: value` + 正文段落）；`--json` 输出结构化 JSON；`--jq <expr>` 在 CLI 内做字段裁剪（避免污染 agent context）
- **D-07 项目位置与技术栈**：仓库根新建 `cli/` 目录，Go 1.22+，使用 cobra（命令路由）+ resty（HTTP）；产物为单二进制 `blade`

## 需求

### 需求 1 - 智能体在沙盒中无感使用 CLI

**用户故事：** 作为智能体，我想在沙盒里直接运行 `blade memory search "用户偏好"`，无需关心 token、URL 或登录，以便低成本完成记忆查询。

#### 验收标准

1. 当沙盒进程启动时，环境变量 `BLADE_API_URL` 和 `BLADE_API_TOKEN` 应已注入
2. 当智能体执行 `blade memory search "..."` 时，CLI 应从环境变量读取配置并完成请求，无需任何参数
3. 如果 token 缺失或失效，CLI 应在 stderr 输出明确错误（包含修复指引），退出码非 0

### 需求 2 - 记忆 CRUD 命令

**用户故事：** 作为智能体或开发者，我想用统一语法搜索/列举/读取/写入记忆。

#### 验收标准

1. `blade memory search "<query>" [--scope <user|biz_role|skill_comment>] [--owner <id>] [--topic <t>] [--limit <n>]` 应返回按相关度排序的记忆列表
2. `blade memory list [--scope ...] [--owner ...] [--topic ...] [--skill ...] [--limit ...]` 应返回按过滤条件枚举的列表
3. `blade memory get <id>` 应返回单条记忆完整信息
4. `blade memory write --action <add|replace|append> --scope <...> --type <...> --content "..." [--owner <...>] [--target-id <id>] [--reason "..."]` 应创建/更新记忆，replace 必须传 `--target-id` 并建立 supersede 关系
5. 所有命令默认输出语义化文本；加 `--json` 输出 JSON；可叠加 `--jq <expr>` 在 CLI 端裁剪字段
6. 命令的退出码：成功 0，参数错 2，鉴权错 4，服务器错 5，网络错 6
7. `scope` 取值含义：`user` = 关于用户本身的偏好/事实；`biz_role` = 关于某业务角色（owner 形如 `solution:xxx/biz_role:yyy`）；`skill_comment` = 对某 skill 的使用心得（配合 `--skill`）

### 需求 3 - API Token 明文化改造

**用户故事：** 作为用户，我想随时在 Web/API 里查到完整的 token 原文，不希望"创建时只能看一次"。

#### 验收标准

1. 创建 token 时应在 `user_api_keys` 表的 `plaintext` 字段保存完整原文
2. `GET /api/user/api-keys/` 列表响应中每条应包含 `plaintext` 字段（完整 token）
3. `GET /api/user/api-keys/{id}` 详情响应应包含 `plaintext` 字段
4. 鉴权中间件应继续基于 hash 字段校验（不变），保证不影响现有鉴权路径
5. 数据库迁移应处理存量数据（存量 token 的 `plaintext` 字段为 NULL，前端展示为"原文不可用，请重新生成"）

### 需求 4 - Token 自动创建与注入

**用户故事：** 作为新用户，我希望第一次登录就能在沙盒里直接用 CLI，不需要手动创建 token。

#### 验收标准

1. 当新用户首次完成注册时，系统应自动创建一个 `name="系统自动创建"` 的 active token
2. 当任意会话启动时，若当前用户没有任何 active token（`revoked_at IS NULL`），系统应补建一个同名 token
3. 会话启动构建 `runtime_env` 时，应注入 `BLADE_API_TOKEN`（取该用户 active token 中 `created_at` 最早的一条）和 `BLADE_API_URL`（取后端运行 URL）
4. 这两个环境变量应能被沙盒（local/docker）透传到子进程

### 需求 5 - CLI 的输出哲学

**用户故事：** 作为智能体，我希望 CLI 默认输出尽量少且语义化，避免噪音污染 context。

#### 验收标准

1. 默认输出为人类可读文本（如 `Memory #42` 标题 + `Type: ...` / `Scope: ...` 字段 + 正文）
2. `--json` 切换为单条对象或对象数组的 JSON
3. `--jq <expr>` 调用内嵌 gojq 库对 JSON 结果做表达式裁剪
4. 错误信息单行简洁，包含动作建议（如 `error: token rejected; run 'blade /api-keys list' to verify`）
5. 列表命令默认 limit=20，避免一次返回过多条目

### 需求 6 - 单二进制分发

**用户故事：** 作为运维，我希望 CLI 是单文件二进制，能放进沙盒镜像和用户机器。

#### 验收标准

1. `go build` 产出单一可执行文件，无运行时依赖
2. 支持 `linux/amd64` 与 `linux/arm64` 交叉编译（沙盒镜像需要）
3. `blade version` 输出版本号 + git commit
