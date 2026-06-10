---
name: 应用发布指南
description: >-
  将开发完成的应用发布上线：编写 blade-app.yaml 清单、执行 blade deploy、查看状态和下线
---

## 何时使用

当应用开发完成，用户想要正式上线、长期访问或分享时，阅读本指南进行发布。

## 执行流程

```mermaid
flowchart TD
  A[应用开发完成] --> B[构建前端产物]
  B --> C[编写 blade-app.yaml]
  C --> D[运行 blade deploy]
  D --> E{发布成功?}
  E -- 是 --> F[将访问地址告知用户]
  E -- 否 --> G[检查错误并修复]
  G --> D
```

## 为什么需要发布

开发态预览会随容器在 30 分钟无活动后被回收。发布功能把应用部署成一个独立、长期运行的线上实例。

## 发布步骤

### 1. 编写清单文件

在项目目录（`$PROJECT_NAME/`）里创建 `blade-app.yaml`。发布系统会把 **清单文件所在目录** 作为发布快照根目录复制到发布容器里；如果清单在 `$PROJECT_NAME/blade-app.yaml`，发布容器内的工作目录就是该项目目录，能直接看到 `backend/`、`frontend/` 等子目录。

```yaml
name: 住宿登记系统
start: cd backend && python -m uvicorn app:app --host 0.0.0.0 --port 5001
port: 5001
icon: "🏨"
include:
  - backend/**
  - frontend/dist/**
  - blade-app.yaml
```

### 2. 关于 `start` 命令

- 应用必须监听 `0.0.0.0` 上的 `port`
- 不要用前端 dev server — 前端要先构建产物（如 `npm run build`）再用生产方式提供服务
- 发布容器只运行这一条 `start` 命令。若是前后端分离的应用，建议把前端构建成静态文件交给后端统一托管（单进程、单端口），`port` 填后端端口
- `start` 的路径相对于发布容器工作目录，也就是 `blade-app.yaml` 所在目录；因此清单在 `$PROJECT_NAME/` 里时，应该写 `cd backend && ...`，不要再写 `cd $PROJECT_NAME/backend && ...`
- 清单字段里没有 `copy_dir`。如果只想复制部分文件，使用 `include`（glob 列表）明确声明要进入发布容器的文件；路径同样相对于 `blade-app.yaml` 所在目录
- `include` 要覆盖启动命令依赖的全部文件。典型前后端项目可包含 `backend/**`、`frontend/dist/**`、`blade-app.yaml`；如果后端还依赖配置、数据文件或 requirements，也要一并写入
- 默认会把整个工作区（含已安装好的依赖）打包进发布容器，依赖无需重装；若只想发布部分文件，可在清单里加 `include` 收窄

### 3. 执行发布
必须到项目目录（`$PROJECT_NAME/`）,包含blade-app.yaml的位置里执行

```bash
blade deploy
```

无需任何参数，会自动识别当前会话。命令会输出应用的访问地址，请转告用户。

## 其他命令

- `blade deploy status` — 查看当前会话应用的发布状态
- `blade undeploy` — 下线应用
- 再次运行 `blade deploy` 即更新线上版本（系统会先确认新版本可用，再替换旧版本，更新过程不中断旧应用）

用户也可以在「我发布的应用」页面查看和下线自己发布的所有应用。
