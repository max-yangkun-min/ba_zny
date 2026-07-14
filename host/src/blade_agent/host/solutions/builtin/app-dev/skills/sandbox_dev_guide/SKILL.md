---
name: 沙盒开发环境指南
description: >-
  沙盒容器内的开发环境说明：端口映射、后台任务管理、前后端通信、连通性自测、预览推送（blade ui）、容器生命周期
---

## 何时使用

当智能体需要在沙盒容器内启动服务、管理进程、测试连通性或将界面推送给用户时，阅读本指南。

## 执行流程

```mermaid
flowchart TD
  A[启动服务] --> B[tmux new-session 启动进程]
  B --> C[绑定到 0.0.0.0 + 约定端口]
  C --> D[用 curl localhost 自测]
  D --> E{自测通过?}
  E -- 是 --> F[blade ui 推送预览]
  E -- 否 --> G[tmux capture-pane 查看日志]
  G --> H[kill-session 后重启]
  H --> B
```

## 可用端口

你跑在一个沙盒容器里。对外开放的端口由运行时分配，列在 AGENTS.md 的端口表里——**表里的端口号就是用户访问地址里的端口号（同号）**。监听时 host 必须用 `0.0.0.0`。

**约定：**
- **前端**从端口表中选择一个当前未监听的端口。先运行 `ss -ltn` 检查，禁止直接假设第一个端口可用。下文命令里的 `<前端端口>` 一律替换成实际选择的端口号。
- **后端**用容器内 `5001`：它只供前端通过 vite proxy 转发，不对外暴露，因此固定用 5001 即可，不占用对外端口。

## 服务管理（tmux）

使用 tmux 管理长进程，防止服务意外退出后无法恢复。每个服务跑在独立的 tmux session 中：

### 启动服务

```bash
# 后端（session 名: backend）：监听容器内 5001，仅供前端代理访问
tmux new-session -d -s backend "cd $PROJECT_NAME/backend && pip install -r requirements.txt && python -m uvicorn app:app --port 5001 --host 0.0.0.0"

# 前端（session 名: frontend）：监听检查后选定的 <前端端口>
tmux new-session -d -s frontend "cd $PROJECT_NAME/frontend && npm install && npm run dev -- --port <前端端口> --host 0.0.0.0"
```

### 查看状态

```bash
tmux ls                          # 列出所有 session
tmux capture-pane -t backend -p  # 查看后端最近输出
tmux capture-pane -t frontend -p # 查看前端最近输出
```

### 重启服务

```bash
tmux kill-session -t backend
tmux new-session -d -s backend "cd $PROJECT_NAME/backend && python -m uvicorn app:app --port 5001 --host 0.0.0.0"
```

### 查看端口占用

```bash
ss -ltnp        # 查看所有监听端口
```

## 前后端通信

- **前端代码必须用相对路径**调后端（如 `fetch('/api/v1/...')` 或模板自带的 `requestJson('/api/...')`），**禁止**硬编码后端地址
- 浏览器在用户机器上、看不到容器内端口，硬编码必然连不上
- 模板的 `frontend/vite.config.ts` 已把 `/api`、`/socket.io` 等路径 proxy 到后端 `http://localhost:5001`，按约定启动即可，**无需修改**

## 连通性自测

服务起好后，在容器内用 `localhost` + 容器内端口自测，确认进程真的在监听、接口能返回：

```bash
curl -i "http://localhost:<前端端口>/"   # 前端
curl -i "http://localhost:5001/api/..."  # 后端接口（容器内）
```

## 把界面展示给用户

应用跑起来、自测通过后，用 `blade ui` 把它显示到用户界面右侧的预览区。`blade ui` 会把这个实际地址登记到当前会话；如果服务更换端口，需要再次执行。地址使用选定前端端口那行的「访问地址」：

```bash
# 把应用推到右侧预览
blade ui --url "<用户访问地址>"

# 把一段 HTML 文件作为卡片嵌入对话
blade ui --html ./report.html --title 报告
```

`--url` 默认放右侧预览，`--html` 默认嵌在对话里；需要时用 `--preview` / `--inline` 显式指定位置。只在应用确实就绪后再推，别把半成品展示给用户。

## 生命周期

容器 30 分钟无活动会自动回收，回收后所有进程消失。长时间任务或需要用户保持预览时，请提前告知用户。
