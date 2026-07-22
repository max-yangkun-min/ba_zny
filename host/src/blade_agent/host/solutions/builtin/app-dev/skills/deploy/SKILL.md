---
name: deploy
description: >-
  当用户明确要求把应用正式上线、长期运行、通过固定地址访问或分享给他人时使用；
  生成独立可构建的 Dockerfile 和 docker-compose 部署清单，交给 Blade OS 完成部署与后续管理。
  只是本地预览、临时调试，或用户还没要求正式上线时不要触发。
---

# 部署上线

把当前应用交给 Blade OS 管理成一个独立、长期运行的服务。产出的部署清单必须自包含——不
依赖当前开发沙盒里已经装好的依赖或运行时，Blade OS 会在一个全新的、干净的容器里重新构建
它。你只负责生成部署清单这几个文件；打包、上传、后续管理全部由本 skill 自带的脚本完成。

## 何时使用

用户明确说"发布""上线""部署""长期访问""分享给别人用"这类诉求时使用。仅仅是想临时
预览一下页面效果、还在来回改需求、或用户没提出上线诉求时不要触发——继续用 `blade ui`
展示即可。

## 前置条件

- 应用已经能在当前沙盒里正常运行（本地预览过、用户确认过效果）。
- 知道应用监听的端口、启动方式，以及它依赖哪些运行时/包管理器（Node、Python、Go 等）。

## 标准流程

### 1. 生成专属 Dockerfile

大多数应用是单个服务，一个 Dockerfile 就够；只有真的需要多个组件独立运行时（比如前端
和后端分开跑、或者还需要一个数据库容器），才为每个组件各写一个 Dockerfile，
`deploy/docker-compose.yaml` 里对应一个 service——不需要提前专门判断"单容器还是多容器"，
分析项目实际有几个需要独立运行的组件，直接照着写就行。

**不要**假设 Blade OS 的执行环境里已经有 Node/Python/任何依赖——它是一个全新的容器，
必须在 Dockerfile 里把运行时、依赖安装、构建这几步都写清楚。按技术栈参考：

**Node 项目必须先写 `.dockerignore` 排除 `node_modules`**（放在 `build.context` 指向的
目录下，通常是项目根）：当前沙盒里装依赖大概率用的是 pnpm，`node_modules` 下全是指向
`.pnpm` store 的符号链接；如果不排除，`COPY . .` 会把这些符号链接一起拷进镜像，和前一步
`RUN npm ci`/`npm install` 刚生成的真实目录冲突，报错类似
`cannot replace to directory .../node_modules/xxx with file`，构建直接失败（不是网络或
版本问题，排除掉就没事）：

```
node_modules
.git
dist
```

**装依赖务必带上国内镜像源**：Blade OS 构建这个镜像时直接拉 registry.npmjs.org /
pypi.org 常常很慢甚至超时——沙盒自己装依赖时有 `NPM_CONFIG_REGISTRY`/`PIP_INDEX_URL`
自动探测国内网络切镜像，但 Blade OS 那边的 docker build 目前没有这层自动切换，必须在
Dockerfile 里显式指定，不然默认走的是慢的官方源。下面的例子都已经带上了。

Node（有构建步骤，比如 Vite/Next 打包成静态产物后用 Node 托管）：

```dockerfile
FROM node:20-slim
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm config set registry https://registry.npmmirror.com && \
    (npm ci --omit=dev || npm install --omit=dev)
COPY . .
RUN npm run build
EXPOSE 3000
CMD ["node", "dist/server.js"]
```

Node（纯前端静态产物，构建后用 nginx 托管）：**直接在沙盒里把静态产物构建出来，
Dockerfile 只管拷贝产物，不要在 Blade OS 那边重新装依赖、重新构建**——沙盒里本来就
已经装好 Node、配好网络/镜像源，构建这一步在沙盒里跑最快；这样 Blade OS 那边的
Dockerfile 完全不需要出现 `FROM node`，只依赖体积小、几乎所有环境都已缓存的
`nginx:alpine`，彻底避开"每次重新部署都要在 Blade OS 里重新装一遍前端依赖"：

```bash
npm run build   # 在沙盒里执行，产出 dist/ 目录，把它一起打进部署归档
```

```dockerfile
FROM nginx:alpine
COPY dist/ /usr/share/nginx/html
EXPOSE 80
```

这个模式下 `.dockerignore` **不要**把 `dist` 也排除掉——上面通用示例列的 `dist` 是给
"在 Blade OS 里现场构建"那种场景用的（构建前先清掉旧产物），这里 `dist/` 就是要拷进
镜像的东西，排除了 `COPY` 会找不到文件。

Python：

```dockerfile
FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -i https://pypi.tuna.tsinghua.edu.cn/simple -r requirements.txt
COPY . .
EXPOSE 8000
CMD ["python", "app.py"]
```

不要在 Dockerfile 里写死跟具体部署环境相关的东西（比如访问域名），启动命令要监听
`0.0.0.0:<端口>`，不能只监听 `127.0.0.1`。

### 2. 端口规划

```bash
bash .agents/skills/deploy/scripts/deploy.sh pick-port
```

返回 `{"port": <数字>}`——这是这台宿主机当前真正空闲的端口（真实探测，不是瞎猜），
拿到之后直接写进 `deploy/docker-compose.yaml` 的 `ports` 字段。**不要自己随手挑一个数字**
（比如 8080/8888/9090 这类常见端口大概率已经被别的服务占用，实测报过冲突）。

同一个 `--app-name` 重新部署时继续复用同一份 compose 里已经写的端口（保持访问地址
不变），不用重新 `pick-port`；只有第一次部署或者明确要换端口时才需要重新要一个。

### 3. 生成 deploy/docker-compose.yaml

只使用下列字段，其余字段(`extends`/`profiles`/`configs`/`secrets`/`healthcheck`/
`labels`/`env_file`/`deploy`等)一律不支持，写了会被直接拒绝：

`build`(`context`+`dockerfile`)/`image`/`container_name`/`command`/`environment`/
`ports`/`volumes`/`depends_on`/`restart`/`networks`。

```yaml
services:
  app:
    build:
      context: .
      dockerfile: Dockerfile
    ports:
      - "8080:3000"   # 宿主:容器
    restart: unless-stopped
```

多容器时每个服务一个 `build`，用 `depends_on` 声明启动顺序（只影响启动顺序，不支持按
健康状态门控）。

### 4. 生成 deploy/meta.yaml

```yaml
install_required: true
compose_file: docker-compose.yaml
service_url: http://<真实可访问地址>:<第 2 步选的端口>/   # 不能写 localhost
health_check:
  type: http          # 或 tcp
  target: http://<真实可访问地址>:<第 2 步选的端口>/   # http 类型要写完整 URL，不是只写路径；
                                                        # tcp 类型写 host:port
  expected_status: 200
  interval_seconds: 10
  timeout_seconds: 3
  retries: 3
  start_period_seconds: 15
```

`target` 必须是完整 URL(直接传给探活逻辑发请求),通常跟 `service_url` 一致;只写一个
路径(比如 `/`或 `/healthz`)会探活失败,报错里能看到具体原因。

### 5. 触发部署

```bash
bash .agents/skills/deploy/scripts/deploy.sh up --app-name "<应用名>" --title "<展示名>"
```

- `--app-name` 是这次部署的身份标识：字符串，同一个应用重新部署时必须用同一个值（保留
  访问地址和数据），换了新值会被当成一个全新的独立应用。
- 默认在当前工作目录（`deploy/` 所在的项目根）下操作；如果 `deploy/` 不在当前目录，加
  `--app-dir <绝对路径>` 指定。
- 这个脚本内部回调的是 blade-agent server 自己的接口（用沙盒里现成的
  `$BLADE_API_URL`/`$BLADE_API_TOKEN`，跟 `blade` 命令行同一套凭证），不会、也不能直接
  连 Blade OS——转发和鉴权都在 server 端完成，脚本和沙盒都碰不到 Blade OS 的密钥。

### 6. 回执用户

命令成功会返回 JSON，包含 `service_url`（可能暂时为空，Blade OS 还在异步构建/启动）、
`status` 和 `archive_path`。把 `service_url` 告诉用户；`archive_path`（形如
`deploy/<slug>.zip`）是这次上传给 Blade OS 的归档在项目里的一份副本，出现在"项目文件"
面板里，用户可以自己下载去手动部署——项目本身被删除时这份文件会一起消失，不需要单独清理，
不必特意提醒用户去删。如果响应是错误（比如端口冲突、compose 字段不支持），把报错信息转述给
用户并按对应步骤修正后重试。

## 后续管理

用户在对话里提出下列诉求时，直接调用脚本对应子命令，不需要重新走一遍生成流程：

- "现在什么状态" → `bash .agents/skills/deploy/scripts/deploy.sh status --app-name "<应用名>"`
- "看下日志" → `bash .agents/skills/deploy/scripts/deploy.sh logs --app-name "<应用名>" --tail 200`
- "停用" → `deploy.sh stop --app-name "<应用名>"`（保留容器和数据，停止运行）
- "重新上线/重启" → `deploy.sh start --app-name "<应用名>"`；如果之前状态是异常/失败，
  用 `deploy.sh retry --app-name "<应用名>"`
- "下线/删掉" → `deploy.sh down --app-name "<应用名>"`（彻底删除容器、卷、访问地址）

## 常见问题

- **报错"未找到 deploy/docker-compose.yaml 或 deploy/meta.yaml"**：先完成第 1-4 步生成
  这两个文件，再执行 `deploy.sh up`。
- **报错提到不支持的字段**：检查 compose 是否用了白名单外的字段（常见:
  写了`healthcheck`/`env_file`，或者在 `depends_on` 里写了 `condition`），改用 meta.yaml
  的 `health_check` 表达探活需求。
- **报错端口冲突**：重新 `deploy.sh pick-port` 要一个新端口，改 compose 后 `deploy.sh up`
  （极少见——`pick-port` 已经做过真实探测,几乎不会撞;真撞上大概率是两次 `pick-port`
  之间被别的进程抢先占用了,重试一次就好）。
- **`BLADE_API_URL`/`BLADE_API_TOKEN`/`BLADE_SESSION_ID` 未设置**：说明当前不在正常的
  Blade Agent 会话沙盒里执行，不要尝试手动设置这些变量绕过检查。
