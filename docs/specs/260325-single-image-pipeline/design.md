# 技术设计文档

## 架构概览

本次方案采用“单镜像 + 后端托管前端”的结构。构建阶段使用多阶段 Dockerfile，将前端构建阶段、Python 依赖阶段与最终运行阶段拆开，以便最大化利用 BuildKit 缓存；运行阶段只保留一个 Python 进程，不再在容器内运行独立 nginx。

```mermaid
flowchart LR
  subgraph build["Docker Build"]
    W["Web build stage\npnpm install + pnpm build"]
    P["Python deps stage\nuv sync --no-dev"]
    R["Runtime stage\ncopy venv + web dist + app code"]
    W --> R
    P --> R
  end

  subgraph runtime["Container Runtime"]
    API["FastAPI + Socket.IO"]
    STATIC["Static frontend + SPA fallback"]
    DAV["/frontend_config WebDAV-like storage"]
    DATA["Mounted config volume"]
    API --> STATIC
    API --> DAV
    DAV --> DATA
  end
```

## 关键设计决策

| 决策 | 方案 | 原因 |
|------|------|------|
| 前端托管方式 | FastAPI 直接托管前端 | 避免单容器内引入 Nginx 双进程与额外反代配置 |
| WebDAV 实现 | 后端实现轻量文件接口 | 当前生产态不存在 WebDAV 能力，开发态 Vite 插件仅供本地使用 |
| 持久化方式 | 挂载目录保存 `frontend_config` | 满足跨容器重启保留配置 |
| 缓存方案 | Buildx GHA cache + 多阶段分层 COPY | 满足前后端分别命中缓存的目标 |
| 镜像发布 | 同镜像推送 GHCR 与阿里云 | 满足主仓库与外部同步要求 |

## 运行时设计

### 1. 前端静态资源托管

- 在后端应用启动时，如果存在构建后的前端目录，则挂载静态资源目录。
- 对非 `/api`、`/socket.io`、`/static`、`/frontend_config` 请求做 SPA fallback，返回 `index.html`。
- 这样浏览器在同源下访问页面时：
- API 仍走 `/api/*`
- Socket.IO 仍走 `/socket.io`
- 前端配置仍走 `/frontend_config/settings.json`

### 2. `frontend_config` 持久化接口

- 新增 `/frontend_config/{path}` 路由：
- `GET` 读取文件
- `PUT` 写入文件
- `DELETE` 删除文件
- 限制访问范围仅在配置根目录下，防止路径穿越。
- 默认持久化目录通过环境变量配置，例如 `FRONTEND_CONFIG_DIR`；应用内默认使用相对目录 `data/frontend_config`，Docker 镜像内默认设为 `/app/data/frontend_config`。
- 部署时由容器编排或 `docker run -v` 挂载宿主机目录。

### 3. CORS 与同源

- 生产环境在单域部署下，前端默认可使用空 `backendUrl` 走当前域名。
- 现有 CORS 可以先保持兼容，不强行在本次收紧策略，避免引入额外前后端行为变化。

## Docker 设计

### 目标文件

- 保留并重写 `cicd/Dockerfile` 为单镜像多阶段 Dockerfile
- 删除旧的：
- `cicd/backend.base.Dockerfile`
- `cicd/web.base.Dockerfile`
- `cicd/web.Dockerfile`

### 分层策略

1. `web-build` 阶段
   - 先复制 `web/package.json`、`pnpm-lock.yaml`、workspace/package manifests
   - 执行 `pnpm install --frozen-lockfile`
   - 再复制前端源码并 `pnpm build`
2. `python-deps` 阶段
   - 先复制 `pyproject.toml`、`uv.lock` 与各 Python 子模块 `pyproject.toml`
   - 执行 `uv sync --no-dev`
   - 再复制 Python 源码
3. `runtime` 阶段
   - 复制 Python 虚拟环境
   - 复制前端 `dist`
   - 复制运行所需源码
   - 设定默认数据目录与启动命令

### 缓存效果

- 前端未变化时，`web-build` 阶段会命中缓存。
- Python 依赖与源码未变化时，`python-deps` 阶段会命中缓存。
- 最终镜像仅在任一来源产物变化时更新对应层。

## GitHub Actions 设计

### 触发策略

- `push`:
  - 仅监听 `main`
- `workflow_dispatch`:
  - 任意分支可手动触发

### 作业结构

1. `validate-python`
   - `uv sync --group dev`
   - `ruff format --check`
   - `ruff check`
2. `validate-web`
   - `pnpm install --frozen-lockfile`
   - `pnpm lint`
   - `pnpm typecheck`
3. `build-and-push`
   - 登录 GHCR
   - 登录阿里云
   - 使用 `docker/setup-buildx-action`
   - 使用 `docker/build-push-action` 构建单镜像并同时推送两个 registry

### Tag 设计

- 分支 tag：
  - `${sanitized_branch}-${github.run_number}`
- 辅助 tag：
  - `latest`
- 可选补充：
  - `${github.sha}`

其中 `sanitized_branch` 需要把 `/` 转为 `-` 并统一小写，避免不合法 tag。

## API 与数据设计

### 新增环境变量

| 变量 | 说明 | 默认值 |
|------|------|--------|
| `FRONTEND_DIST_DIR` | 前端构建产物目录 | `<server package>/../web_dist` 或镜像内固定目录 |
| `FRONTEND_CONFIG_DIR` | `frontend_config` 持久化目录 | `data/frontend_config`（Docker 镜像内为 `/app/data/frontend_config`） |

### WebDAV 路由行为

| 方法 | 路径 | 行为 |
|------|------|------|
| `GET` | `/frontend_config/{path}` | 读取文件；不存在返回 404 |
| `PUT` | `/frontend_config/{path}` | 写入文件；新建返回 201，覆盖返回 204 |
| `DELETE` | `/frontend_config/{path}` | 删除文件或目录；成功返回 204 |
| `OPTIONS` | `/frontend_config/{path}` | 返回允许的方法与 CORS 头 |

## 测试策略

### 自动校验

- Python lint
- Web lint/typecheck
- Docker build 冒烟校验至少确保镜像可构建

### 本地验证

1. 构建镜像
2. 运行容器并挂载 `FRONTEND_CONFIG_DIR`
3. 访问前端首页，确认静态页面可打开
4. 调用 `PUT /frontend_config/settings.json` 后重启容器，确认 `GET` 仍能读到之前内容

## 安全考虑

- `frontend_config` 文件接口必须限制路径范围，禁止写入配置目录之外。
- 不在仓库中提交任何 registry 明文凭据。
- 镜像同步到阿里云通过独立登录步骤完成，不在镜像层写死仓库地址或密钥。
