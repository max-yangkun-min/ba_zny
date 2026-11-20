---
name: deploy
description: >-
  当用户明确要求把应用正式上线、长期运行、通过固定地址访问或分享给他人时使用；
  生成独立可构建的 Dockerfile，通过 `blade app deploy up` 的参数把端口、启动命令这些信息
  交给 Blade OS 完成部署与后续管理。只是本地预览、临时调试，或用户还没要求正式上线时不要
  触发。用户明确提到"应用市场"/"应用商店"/"上架"/"让别人也能装这个应用"时，那是
  publish skill 的范畴，不是这个。
---

# 部署上线

页面预览先 inspect `platform:ui/show`，再用 `lazy_tool_run` 调用 `platform:ui/show`；上线管理仍用 `blade app deploy`。

把当前应用交给 Blade OS 管理成一个独立、长期运行的服务。构建产物必须自包含——不依赖当前
开发沙盒里已经装好的依赖或运行时，Blade OS 会在一个全新的、干净的容器里重新构建它。你只
负责写 Dockerfile；`docker-compose.yaml`/`meta.yaml` 不用手写、也不支持手写——`blade app
deploy up` 接收结构化参数（端口、启动命令、环境变量……）后由服务端直接生成，磁盘上不管有
没有这两个文件都不采信。当前只支持单容器（见「标准流程」）。打包、上传、后续管理全部由
`blade app deploy` 命令完成。

## 何时使用

用户明确说"发布""上线""部署""长期访问""分享给别人用"这类诉求时使用。仅仅是想临时
预览一下页面效果、还在来回改需求、或用户没提出上线诉求时不要触发——继续用 `lazy_tool_run` 的 `platform:ui/show`
展示即可。

**"发布"两个字本身有歧义，跟 publish skill 区分**：用户提到"应用市场"/"应用商店"/
"上架"/"让其他用户也能发现、安装这个应用"时，这是把已上线的应用列到 Blade OS 应用
市场供别人安装（`publish` skill 的范畴），不是这里的"上线"（让应用本身能被访问）——
两者是前后两个独立动作，不要因为出现"发布"就默认当成上线来处理，先看清楚用户到底
是要"让应用能被访问"还是"让应用出现在市场里给别人装"。

## 前置条件

- 应用已经能在当前沙盒里正常运行（本地预览过、用户确认过效果）。
- 知道应用监听的端口、启动方式，以及它依赖哪些运行时/包管理器（Node、Python、Go 等）。

## 上线前的构建输入

生成 Dockerfile 前读取 [构建输入检查](references/build-inputs.md)，确认服务地址来自配置、数据进入构建归档、开发数据库被 `.dockerignore` 排除。

## 标准流程

写好 Dockerfile 后直接走「触发部署」里的参数化流程——不用手写 `docker-compose.yaml`/
`meta.yaml`，`blade app deploy up` 的参数由服务端生成这两个文件。`deploy/` 下如果已经
有从软件工厂起步骨架带来的这两个文件（比如 `pocketbase` skill「发布」一节提到的那几个
文件），不用管它们、不用替换里面的占位符——参数化流程不采信项目目录里现成的这两个文件，
只认这次调用传的参数；那几个文件保持原样就行，不会被打进最终归档。

容器支持范围和超出能力时的处理见上述构建输入检查。

### 1. 生成专属 Dockerfile

大多数应用是单个服务，一个 Dockerfile 就够。

**平台目前只支持发布一个"对外访问入口"**：`service_url`/`public_url` 只有一个字段，
发布域名代理也只转发到一个端口。所以**"需要被浏览器直接访问"的容器只能有一个**——
前后端要分开跑时，把它们合并成同一个容器对外服务，不要拆成两个都需要独立公网地址的
容器，第二个会发布不出去，出了内网网关就打不通。优先让一个进程同时 serve API 和
构建好的前端静态文件（最常见：后端框架托管 `dist/`）；确实需要两个独立进程时，跟
`pocketbase` skill「除了 PocketBase 还需要一个自建后端时」一节同样的做法——**不要用
`tini`/`dumb-init` 当 PID1**：沙盒镜像（`FROM` 的就是它）里没装这两个，离线环境也装
不上。改用纯 shell 的入口脚本，`bash` 沙盒镜像里是有的：

```bash
#!/bin/bash
set -e
process1 &  # 对外服务的那个进程
p1=$!
process2 &  # 自建后端，只监听 loopback
p2=$!
trap 'kill "$p1" "$p2" 2>/dev/null' TERM INT
# wait -n 退出码就是先退出那个进程的退出码——任一进程崩了它也会非零，
# set -e 下会当场终止脚本，exit_code=$? 和下面的 kill 都不会跑到，另一个
# 进程变孤儿（Codex review 指出的真实问题）。这一步必须先关掉 errexit
# 才能把退出码接住。
set +e
wait -n "$p1" "$p2"   # 任一进程退出就跟着退出，不留另一个变孤儿
exit_code=$?
kill "$p1" "$p2" 2>/dev/null
exit "$exit_code"
```

同样**不要引入 nginx/独立反代**：沙盒镜像不带 nginx，离线环境装不上，平台也没有现成的
多进程 supervisor 模板可靠编排它。

**Dockerfile 统一放在 `deploy/Dockerfile`**；下面的 `COPY . .` 拷的是**整个项目**
（`server/`、`client/`、`node_modules/` 等都在内），不是 `deploy/` 目录自己这一个文件
——`--build-context` 默认值就是"项目根目录"（跟 `--dockerfile` 默认的 `deploy/Dockerfile`
配套），不用自己算，见「触发部署」一节。

**先要一下沙盒镜像标签，Dockerfile 里的 `FROM` 用它，不要用 `node:xx`/`python:xx`
这类要另外拉取的官方镜像**：

```bash
blade app deploy sandbox-image
```

返回 `{"image": "<镜像地址:标签>"}`——这就是当前会话沙盒本身用的镜像，里面已经装好
Node/Python 等常见运行时。沙盒镜像由 BSS 在其宿主机管理；BA 不连接 Docker daemon。这个
镜像启动会话就必须已经缓存在本地，`FROM` 它不需要额外联网拉取，离线/内网隔离环境下
也能正常构建——这是比 `FROM node:xx`/`FROM python:xx`(需要另外联网拉取、且离线环境
完全不可控)更稳妥的默认选择。**`FROM` 必须精确等于这个返回值，不支持任何第二个
镜像**——`blade app deploy up` 会硬校验这一点，写成别的镜像（哪怕是官方精简镜像、
哪怕只是标签不一样）一律直接拒绝：离线部署环境的宿主机上确定缓存了的镜像只有当前
沙盒自己这一个。

**Node 项目不用重新装依赖，`node_modules` 直接跟着归档一起打包、Dockerfile 里直接
`COPY` 复用，不要再写 `RUN npm ci`/`npm install`**：Dockerfile 现在 `FROM` 的是跟当前
沙盒同一个镜像（见上一步），沙盒里已经装好的 `node_modules` 拿来就能用，跳过重装既不用
联网、也更快。`.dockerignore` 只需要排除 `.git` 这类无关内容即可，**不要**排除
`node_modules`。

**原生模块(`better-sqlite3`/`sharp`/`bcrypt` 这类,`pnpm install`/`npm install` 输出里
会有一行 `Ignored build scripts: xxx`)是否编译好了,`blade app deploy up` 打包前会自动检查、
缺了就补编译，不用你自己操心部署这一步**——但**当前沙盒里想先本地跑起来看效果，遇到
`require()` 报 `invalid ELF header`/直接找不到模块这类原生模块相关的错，不要用 `pnpm
approve-builds`/`pnpm rebuild` 去修**：`pnpm approve-builds` 是交互式命令（要方向键选、
空格勾、回车确认），非交互脚本环境里跑了等于没跑——只打印一遍菜单就退出，什么都没批准，
`exit 0` 但没编译；`pnpm rebuild <包名>` 同样不可靠，实测甚至会把已经编译好的产物删掉、
却没能重新编译成（`exit 0`、空输出，产物反而没了）。唯一反复实测可靠的办法是绕开 pnpm
的审批机制，直接进包目录用 node-gyp 编译——**不要用 `npx --yes node-gyp`**：`npx` 解析
node-gyp 走的是 npm 包解析/registry 路径，跟 npm 自己内部那份 node-gyp 互不复用缓存，
沙盒没联网、又没提前跑过 `npx node-gyp`（`~/.npm/_npx` 缓存是空的）的话，会尝试连
registry 卡住/失败（实测复现过）。用 npm 自带那份（随 npm 一起装好，不用联网解析）：

```bash
cd node_modules/<包名> && node "$(npm root -g)/npm/node_modules/node-gyp/bin/node-gyp.js" rebuild
```

Node（有构建步骤，比如 Vite/Next 打包成静态产物后用 Node 托管），`<沙盒镜像>` 替换成
上面 `sandbox-image` 拿到的实际标签：

```dockerfile
FROM <沙盒镜像>
WORKDIR /app
COPY . .
RUN npm run build
EXPOSE 3000
CMD ["node", "dist/server.js"]
```

（`npm run build` 用的是已经拷进来的 `node_modules` 里现成的构建工具，不需要额外
`npm install`，也不需要联网。）

Node（纯前端静态产物，构建后托管静态文件）：**直接在沙盒里把静态产物构建出来，
Dockerfile 只管拷贝产物**——沙盒里本来就已经装好 Node、配好网络/镜像源，构建这一步
在沙盒里跑最快。`FROM` 仍然必须是上面 `sandbox-image` 拿到的那个值，**不要换成
`nginx:alpine` 这类"体积更小"的第二个镜像**——离线部署环境的宿主机上缓存的只有
沙盒这一个，托管静态文件改用沙盒里已经装好的 Python：

```bash
npm run build   # 在沙盒里执行，产出 dist/ 目录，把它一起打进部署归档
```

```dockerfile
FROM <沙盒镜像>
WORKDIR /app
COPY dist/ .
EXPOSE 8080
CMD ["python3", "-m", "http.server", "8080", "--bind", "0.0.0.0"]
```

这里的 `dist/` 就是要拷进镜像的东西，`.dockerignore` 不要把它排除掉，否则 `COPY`
会找不到文件。

Python，同样 `<沙盒镜像>` 替换成 `sandbox-image` 拿到的实际标签：

```dockerfile
FROM <沙盒镜像>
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
blade app deploy pick-port
```

返回 `{"port": <数字>}`——这是这台宿主机当前真正空闲的端口（真实探测，不是瞎猜）。
**不要自己随手挑一个数字**（比如 8080/8888/9090 这类常见端口大概率已经被别的服务占用，
实测报过冲突）。这个端口不用写进任何文件，「触发部署」一步直接当 `--host-port` 传给
`blade app deploy up`。

同一个项目重新部署时优先复用上一次的端口（保持访问地址不变），不是每次都重新
`pick-port`：这次对话里刚部署过就直接沿用刚才那个值；接手一个更早之前已经上线的
项目、自己没有这个端口的记忆时，先 `blade app deploy status` 看返回的 `service_url`
（形如 `http://<host>:<端口>/`），把里面的端口原样传回去。只有第一次部署、或者
`status` 也查不到端口（比如从没成功部署过）时，才需要重新 `pick-port` 要一个。

### 3. 触发部署

不用手写 `docker-compose.yaml`/`meta.yaml`，把这些信息通过参数直接传给
`blade app deploy up`：

- `--container-port`：应用在容器内监听的端口（跟 Dockerfile 里的 `EXPOSE`/`CMD` 一致）。
- `--host-port`：第 2 步拿到的端口。**这两个端口必须一起传**，只传一个会报错。
- `--command`（可选）：容器启动命令；不传就用 Dockerfile 自己的 `CMD`/`ENTRYPOINT`
  （PocketBase 这类需要复杂启动逻辑——比如生成超管密码——的场景不要传这个，让
  Dockerfile 的 `ENTRYPOINT` 自己接管）。
- `--env KEY=VALUE`（可重复指定）：需要写死给容器的环境变量，对应「上线前先去掉开发
  环境的地址」一节提到的那些值。
- `--persist-path`（可选）：容器内需要持久化的目录（比如 SQLite 库文件、PocketBase
  的 `pb_data`）。给了会自动挂一个具名卷，数据不会随容器重建丢失。
- `--health-check-path`（可选，默认 `/`）：健康检查探测的路径，是容器内的路径
  （比如 `/healthz`），不是完整 URL——scheme/host/port 由服务端自己拼，不用你算。

图标一般这时候已经在 `start-app` 阶段选过了（见下面「图标」一节），有就直接传
`--icon-name`/`--icon-background`；没有就先跳到「图标」一节选完再回来。

```bash
blade app deploy up --title "<展示名>" \
  --url-name "<英文短名>" \
  --icon-name "<图标名>" --icon-background "<背景色>" \
  --container-port <容器内端口> --host-port <第 2 步拿到的端口> \
  --persist-path "<需要持久化的容器内路径，没有就不传>" \
  --wait
```

- `--wait`：容器创建是异步的，`up` 受理成功不代表已经跑起来。加这个参数让 CLI
  自己轮询到 `status` 变成 `running` 再返回，不用你自己再手动调好几次 `status`
  去确认；默认最多等 180 秒，超时也不代表失败，CLI 会把最后查到的状态原样
  打出来，正常继续按下一节回执用户就行。`status` 变成 `error` 是明确的终态
  （不是还在异步收尾），CLI 会立刻停止轮询、不等满 180 秒退出码也会是非零，
  这种情况才是真的失败，按 `blade app deploy logs` 定位报错。
- 应用身份跟着当前软件工厂项目走，没有 `--app-name` 这个参数（不是可选，是压根
  不存在）：同一个项目重新执行 `up` 落到的永远是同一个应用（不会新建第二个，访问
  地址和数据都保留）——一个项目只对应一个应用，想部署新的独立应用要开新的项目/
  会话，不是在同一个会话里换个名字。「落到同一个应用」时会不会真的重新构建，
  取决于这次归档内容跟上一次是否相同，见后面「改完代码要让改动生效」。
  展示名字服务端一律用当前软件工厂项目自己的名字，不需要传。
- 展示名字（Blade OS 服务管理页面看到的名字）默认就是项目名，不需要额外处理。只有
  用户明确要求"这次上线用一个不一样的展示名字"时才传 `--title "<展示名>"`；用户要求
  的是"重命名这个项目"本身，走 project-management 的重命名能力，不要传 `--title`——
  重命名之后下次执行 `up` 会自动带出新的项目名，不需要在这里手动同步。
- 对外访问域名里的英文短名建议传 `--url-name "<英文短名>"`。它只影响
  `<英文短名>-<short_id>.<域名>` 这一段，不影响中文展示名。优先使用用户明确给出的
  英文产品名、英文简称或项目中已经存在的英文 slug；没有可靠英文名时不要硬编，服务端
  会直接使用 `<short_id>.<域名>`。
- 默认在当前工作目录（`deploy/` 所在的项目根，不是 `deploy/` 本身）下操作；如果不在
  当前目录，加 `--app-dir <绝对路径>` 指定。
- `blade app deploy` 内部回调的是 blade-agent server 自己的接口（用沙盒里现成的
  `$BLADE_API_URL`/`$BLADE_API_TOKEN`，跟 `blade` 命令行同一套凭证），不会、也不能直接
  连 Blade OS——转发和鉴权都在 server 端完成，命令行和沙盒都碰不到 Blade OS 的密钥。

### 4. 回执用户

`status=running` 表示 Blade OS 探活通过。回执优先传响应中的 `external_url`，其次是 `service_url`。两者都为空时，说明应用已运行，请用户向管理员确认访问方式。仍在构建时用 `blade app deploy status` 查看进度。归档副本 `archive_path` 可从「项目文件」下载。

## 图标

优先沿用 `start-app` 阶段选好的图标。需要选择时用 `blade app deploy search-icons --category "<分类>"` 查看候选，参考 [图标库分类](references/icons.md)。缺少合适候选或图标参数返回 422 时，省略图标参数继续。已上线应用用 `blade app deploy change-icon` 更新图标。

## 后续管理

用户在对话里提出下列诉求时，直接调用对应子命令，不需要重新走一遍生成流程：

- "现在什么状态" → `blade app deploy status`
- "看下日志" → `blade app deploy logs --tail 200`
- "停用" → `blade app deploy stop`（保留容器和数据，停止运行）
- "重启一下/重新跑起来"（代码没改） → `blade app deploy start`；之前状态是异常/失败用
  `blade app deploy retry`
- "改了代码重新发一版/重新部署" → 不是 `start`（不重建），直接 `blade app deploy up`
  即可，见下面「改完代码要让改动生效」
- "下线/删掉" → `blade app deploy down`（删容器，数据卷保留 30 天，见下文）
- "换个图标"/"图标不太贴切，换一个" → 先 `blade app deploy search-icons --category "<分类>"`
  挑一个新的 `<图标名>`，再 `blade app deploy change-icon --icon-name "<图标名>"
  --icon-background "<背景色>"`（见上面「图标」一节；不需要重新 `up`，不影响服务运行状态）

### 改完代码要让改动生效：直接 up，不要先 down

**`blade app deploy up` 对已经 `running` 的应用会自动判断这次内容是否真的变了**：归档
内容指纹跟上一次记录的版本不一样，就会真正重新构建、替换容器，`pb_data` 这类具名
持久卷原样保留、不会被清空；内容指纹没变（比如换会话/网络重试导致的重复调用）则
保持幂等，不会做无意义的重建。**不需要、也不应该先 `down` 再 `up`。**

```bash
blade app deploy up ...    # 参数跟上次完全一样，一个都不能少
```

判断这次 `up` 有没有真正触发重新构建，优先看 `updated_at` 有没有跳到刚才这次调用的
时间——内容没变的幂等返回完全不会碰这个字段，一旦真的触发重建，状态机每次流转
（`pulling`/`creating`/…/`running`）都会刷新它，`--wait` 拿到 `running` 那一刻它必然
已经是新时间。**`version` 不能这样直接看**：它是 `status` 真正落到 `running` 之后才
由后台异步任务算出来的，`--wait` 一见到 `running` 立刻返回，这中间有一个窗口——刚拿到
的响应 `status` 已经是 `running`，但 `version` 还没来得及跳，一旦无脑对照旧值会误判
成"没重建"。真要用 `version` 确认版本号，先看 `updated_at` 判断这次是不是真触发了重建，
判定"是"之后再隔几秒重新 `blade app deploy status` 一次，等 `version` 追上；`updated_at`
没跳才是"内容真没变"唯一可靠的证据。

`blade app deploy down` 用于用户明确要下线应用时。容器、镜像和访问地址会被移除，数据卷保留 30 天，期间重新 `up` 可恢复。需要立即彻底删除数据时，在 Blade OS 服务管理的「拆除」弹窗勾选对应选项。

## 常见问题

遇到端口冲突、探活、访问地址或构建产物问题时，读取 [部署排障](references/troubleshooting.md)。
