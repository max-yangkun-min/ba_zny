# 应用开发 v2（vibe-coding-v2）需求文档

> 本文的提示词组装描述已被 [Prompt / Context Assembly](../260817-prompt-context-assembly/) 取代：Solution `AGENTS.md.j2` 正文和动态运行环境现在进入 sourced User Context，不再拼入 system prompt。本文其余产品与部署决策保留为历史记录。

## 简介

旧 vibe-coding 把"用户应用容器"和"智能体执行容器"拆成两套独立 docker 容器，导致：

- 智能体看不到用户应用的进程和端口（自己沙盒里 `lsof :80` 看不到另一个容器内的 uvicorn）
- 智能体无法按用户意愿启停用户应用（compose 模板把进程绑死了）
- 用户应用容器不会自动回收，长期占用资源

应用开发 v2 通过**把两者合并到同一个 session sandbox 容器**解决上述问题，并基于 Solution 机制实现，旧 vibe-coding 保留不动。

## 关键决策

- **D-01** 旧 vibe-coding 路径完整保留，不做 UI 隐藏；新建独立 Solution `vibe-coding-v2`，中文名"应用开发 v2"
- **D-02** 智能体执行和用户应用共用同一容器，复用现有 `DockerSandboxProvider`（即 `SANDBOX_ENABLED=true` 那条路径）
- **D-03** 容器启动时预留 5 个端口段：容器内固定 `5000-5004`，宿主端口从 `30000-30499` 池中按 session 分配
- **D-04** 端口池用 sqlite 表持久化，`(host_port, session_id, container_port, allocated_at, released_at)`；session 回收时释放
- **D-05** 端口分配结果通过扩展 `SolutionRenderContext` + Jinja 渲染，注入到 `AGENTS.md.j2`，智能体进入会话即知端口规则
- **D-06** **零新智能体工具**。智能体用现有 bash（docker exec 进容器）+ 现有 background task 工具管理后台服务
- **D-07** 智能体**不重启容器**。端口预留段够用，进程出问题直接 `kill` 重起；不暴露 docker.sock 也不提供 HTTP 重启端点
- **D-08** Solution 的 `init/run.sh` 复制前端（vite）+ 后端（fastapi）骨架代码到 workspace
- **D-09** 容器生命周期复用现有 `reap_orphans`（30 分钟无心跳自动回收），回收逻辑额外释放端口池
- **D-10** 本期不加 CPU/内存资源限制，后续以独立 issue 跟进
- **D-11** 前端复用通用 `SessionDropdown` 的 Solution 创建流程；新增"应用访问地址"展示组件用于显示宿主端口可访问 URL
- **D-12** AGENTS.md 模板告知智能体：容器内运行、端口规则、background task 用法、进程死了 kill 重起、30 分钟无活动会被回收

## 需求

### 需求 1 — 创建 vibe-coding-v2 会话

**用户故事**：作为业务用户，我想要创建一个"应用开发 v2"会话，以便开始让智能体帮我开发 Web 应用。

#### 验收标准

1. 在 Solution 列表里能看到"应用开发 v2"条目，跟"应用开发"（旧 vibe-coding）并列
2. 创建会话时，系统自动从端口池分配 5 个宿主端口并启动容器
3. 容器启动后，workspace 目录里应包含前端 + 后端骨架代码
4. 端口池耗尽时，创建动作应失败并返回中文友好提示
5. 智能体首条系统提示词中应包含端口分配表（容器内端口 → 宿主端口）

### 需求 2 — 智能体管理用户应用

**用户故事**：作为业务用户，我想让智能体根据我的指令启动/重启/停止前后端服务，以便迭代开发。

#### 验收标准

1. 智能体使用现有 background task 工具启动 `npm dev` / `uvicorn` 等长进程
2. 智能体能通过 `ps`、`lsof`、`ss` 看到容器内所有进程和端口
3. 用户访问宿主端口能直达容器内对应服务
4. 智能体启动服务时绑容器内 `5000-5004` 任一端口
5. 智能体不重启容器；进程异常时 kill 后重起新进程

### 需求 3 — 端口池管理

**用户故事**：作为系统管理员，我希望端口分配能自动管理且容器回收时端口能归还，以便长期稳定运行。

#### 验收标准

1. 创建 session 时从池中分配 5 个未占用端口
2. session 被 `reap_orphans` 回收时释放对应端口
3. 后端重启时，端口池表与实际容器状态对账，孤立端口自动释放
4. 同一时刻最多支持 100 个 vibe-coding-v2 session 并存（500 端口 / 5）

### 需求 4 — 应用访问地址展示

**用户故事**：作为业务用户，我想看到我的应用的访问 URL，以便用浏览器打开。

#### 验收标准

1. session 详情中展示"应用访问地址"区块
2. 数据源是端口池表 + 容器内实时端口探测（`lsof -i`）
3. 用户看到的是可点击的宿主 URL（如 `http://localhost:30021`），不暴露容器内端口
4. 容器内端口未被监听时，对应条目标记为"未启动"

### 需求 5 — 智能体行为约定

**用户故事**：作为产品负责人，我希望智能体清楚容器边界，避免做出违反容器约束的动作。

#### 验收标准

1. AGENTS.md 模板包含：容器内运行、bash 是 docker exec、端口表、background task 用法、不要重启容器、30 分钟无活动会被回收
2. 智能体不会调用 `docker restart` 等容器级命令
3. 智能体起后台服务时不使用 `nohup &`，统一用 background task 工具
