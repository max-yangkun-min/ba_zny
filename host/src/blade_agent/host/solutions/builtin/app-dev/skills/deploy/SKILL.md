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

把当前应用交给 Blade OS 管理成一个独立、长期运行的服务。构建产物必须自包含——不依赖当前
开发沙盒里已经装好的依赖或运行时，Blade OS 会在一个全新的、干净的容器里重新构建它。你只
负责写 Dockerfile；`docker-compose.yaml`/`meta.yaml` 不用手写、也不支持手写——`blade app
deploy up` 接收结构化参数（端口、启动命令、环境变量……）后由服务端直接生成，磁盘上不管有
没有这两个文件都不采信。当前只支持单容器（见「标准流程」）。打包、上传、后续管理全部由
`blade app deploy` 命令完成。

## 何时使用

用户明确说"发布""上线""部署""长期访问""分享给别人用"这类诉求时使用。仅仅是想临时
预览一下页面效果、还在来回改需求、或用户没提出上线诉求时不要触发——继续用 `blade ui`
展示即可。

**"发布"两个字本身有歧义，跟 publish skill 区分**：用户提到"应用市场"/"应用商店"/
"上架"/"让其他用户也能发现、安装这个应用"时，这是把已上线的应用列到 Blade OS 应用
市场供别人安装（`publish` skill 的范畴），不是这里的"上线"（让应用本身能被访问）——
两者是前后两个独立动作，不要因为出现"发布"就默认当成上线来处理，先看清楚用户到底
是要"让应用能被访问"还是"让应用出现在市场里给别人装"。

## 前置条件

- 应用已经能在当前沙盒里正常运行（本地预览过、用户确认过效果）。
- 知道应用监听的端口、启动方式，以及它依赖哪些运行时/包管理器（Node、Python、Go 等）。

## 上线前先去掉开发环境的地址

写 Dockerfile 之前，把访问自身服务的地址改成读环境变量（值在「触发部署」一步的 `--env`
里给），应用要用的数据放进项目目录跟代码一起进归档。上线后别只看页面，有几个入口就验几个。

踩过的坑：上线后页面显示 533 条记录，同一个应用的命令行工具一条都查不到——工具里写死
了开发端口连不上，退回去读 SQLite 库文件也不在。页面走相对路径看着一切正常，断掉的是
不开浏览器的入口。

还有一个反直觉的点：归档不看 `.gitignore`，`*.db` 照样会被打包进去，真正会把它挡在
镜像外面的是 **`.dockerignore`**。

## 标准流程

写好 Dockerfile 后直接走「触发部署」里的参数化流程——不用手写 `docker-compose.yaml`/
`meta.yaml`，`blade app deploy up` 的参数由服务端生成这两个文件。`deploy/` 下如果已经
有从软件工厂起步骨架带来的这两个文件（比如 `pocketbase` skill「发布」一节提到的那几个
文件），不用管它们、不用替换里面的占位符——参数化流程不采信项目目录里现成的这两个文件，
只认这次调用传的参数；那几个文件保持原样就行，不会被打进最终归档。

当前只支持单容器：需要额外的纯后端支撑组件（数据库、缓存）、或单容器但要持久化 2 个
以上独立目录（`--persist-path` 只支持传一个）时，说明这次需求超出了这个 skill 当前的
能力范围，如实告诉用户，不要试图手写 compose 绕过去（手写 compose 已经不再支持，写了
也不会被采信）。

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
Node/Python 等常见运行时。Blade OS 和沙盒本来就共享同一台宿主机的 docker socket，这个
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

命令成功会返回 JSON，包含 `service_url`（可能暂时为空，Blade OS 还在异步构建/启动）、
`external_url`、`verify_url`、`status` 和 `archive_path`。**回执给用户的访问地址：响应里
有 `external_url`（非空）就报它，否则报 `service_url`**——部署环境配了对外域名时后端会给出
`external_url`（形如 `http://<短码>.app.localhost` 或 `http://<英文短名>-<短码>.app.localhost`，这是给用户浏览器用的域名地址），
没配域名时 `external_url` 为空、继续用 `service_url`（形如 `http://127.0.0.1:<端口>/`）——
原样报给用户，**不要自己拼一个域名替换里面的主机名**（真实踩过：连不通）。
**`status` 已经是 `running`、但 `external_url` 和 `service_url` 都是空的**，不是异步
还没跑完（这种情况不会自己变好，重新 `up`/轮询也不会等到值）——当前部署拓扑下没有
任何可靠信号能算出浏览器真正连得到的地址（多见于多实例部署），如实告诉用户"应用已经
在运行，但当前部署环境算不出可直接访问的地址，需要联系部署环境的管理员确认访问方式"，
不要编一个地址、也不要一直重试。
`archive_path`（形如
`deploy/<slug>.zip`）是这次上传给 Blade OS 的归档在项目里的一份副本，出现在"项目文件"
面板里，用户可以自己下载去手动部署——项目本身被删除时这份文件会一起消失，不需要单独清理，
不必特意提醒用户去删。如果响应是错误（比如端口冲突、compose 字段不支持），把报错信息转述给
用户并按对应步骤修正后重试。

**这次 `up` 确实执行了的前提下，`status` 字段就是判断部署是否成功的唯一权威依据，
`running` 就是成功，不要再自己找别的方式二次确认**（前提怎么确认见「改完代码要让改动
生效」——只有重新发布已有应用时才需要看，首次部署不用）——`blade app deploy up`/
`blade app deploy status` 返回 `running`，说明 Blade OS 自己的
探活已经通过了，直接把响应里的用户访问地址回执给用户就完事：有 `external_url`（非空）就报
`external_url`，否则报 `service_url`。不需要、也不应该再自己
`curl`/`retry`/`stop`+`up`/`down`+`up` 折腾一遍去"确认"。

## 图标

**这一步应该在 `start-app` 阶段项目骨架成型时就做完**（见 `start-app` skill），不要拖到
上面「触发部署」才第一次选。应用上线时要从 Blade OS 受控的图标库里挑一个语义贴切的图标，
展示在用户桌面和应用市场——这是标准步骤，不是可有可无的装饰，**即使前面几步遇到报错、
重试折腾了几轮，也不要因为想尽快跑通部署就把这一步漏掉**，至少要按下面的步骤认真查一次
候选列表。只有两种情况允许跳过继续部署：认真查过候选后确实没有满意的（具体到什么
程度算"认真查过"，见下文「不要在分类之间来回试探、空转」），或者图标名/背景色确实
被服务端拒绝（422）——这两种情况下 Blade OS 都会按应用名自动生成一个兜底图标（不
报错，只是不一定精确贴题），是兜底手段，不是默认路径。

事后想换一个更贴切的图标，**重新走 `blade app deploy up` 是没用的**——图标不在打包的
归档内容里，只改图标不改代码时这次 `up` 的内容指纹跟上一次完全一样，会命中「改完代码
要让改动生效」里说的幂等分支，压根不会重新构建，图标跟着 `spec` 一起被忽略，换不掉；
为了换个图标去 `down`+`up` 纯属多余，图标换不掉还得重建容器。用 `blade app deploy change-icon
--icon-name "<图标名>" --icon-background "<背景色>"`
单独换，不影响服务运行状态，立即生效，桌面和应用市场同步更新。

从 Blade OS 的受控图标库里浏览一个语义贴切的图标，分两步：

1. 先根据应用的实际用途，自己判断它属于下面哪一个分类（括号里是这个分类下图标
   典型代表的场景，帮助判断，不是穷举）：

   - **办公效率**：日程/审批/考勤/邮件/文档/会议/行政类（比如学生登记、请假审批、
     培训签到）
   - **业务系统**：订单/财务/商城/库存/合同/发票类（比如进销存、CRM、电商后台）
   - **数据看板**：统计报表/监控大屏/数据分析/可视化类（比如运营指标看板、图表
     展示）
   - **智能体应用**：AI/机器人/对话/助手/科研计算类（比如聊天机器人、AI 评测工具、
     智能问答）
   - **开发工具**：代码/部署/运维/服务器/接口/终端类（比如 CI/CD 面板、API 网关、
     日志查看器）
   - **军事**：舰艇/雷达/无人机/国防/指挥类（军事化系统专用，跟前面几类明显不搭边
     才考虑这个）
   - **其他**：不属于以上任何一类的通用工具/媒体/地图/安全类兜底分类

   拿不准选哪个类目很正常——这些分类边界本来就模糊（比如"AI 数据分析平台"既沾
   智能体应用也沾数据看板），**选一个大致贴近的就行，不需要纠结到底哪个绝对精确**。

2. 用这个分类去查该分类下的全部图标（带 `name`/`category`/`tags`）：

   ```bash
   blade app deploy search-icons --category "<上面选的分类>"
   ```

拿到候选列表后，凭自己对每个图标 `tags` 的理解，从中挑一个语义上最贴切的 `<图标名>`，
再配一个 `<背景色>`（纯装饰，不影响识别，随便挑一个看着协调的即可）——**这一步是你
自己的判断，Blade OS 那边不会替你打分排序**：

**背景色**：`ocean`、`sunset`、`violet`、`forest`、`rose`、`amber`、`slate`、
`teal`、`indigo`、`crimson`

**不要在分类之间来回试探、空转**：这一步的目标是"选一个过得去的图标"，不是"选出
理论最优解"。第一次选的分类里如果没有特别贴切的，**从当前候选里挑一个相对最接近的
就行**，最多再额外查一次 `--category "其他"` 或不传 `--category` 看全量兜底，都还
没有满意的就直接放弃这一步、不传 `--icon-name`/`--icon-background` 继续部署——不要
反复切换分类重新查、更不要因为图标选不出来卡住整个部署流程。

如果发现某次调用因为图标名/背景色不合法被拒绝（`blade app deploy up` 报 422），跳过这一步
（不传 `--icon-name`/`--icon-background`）继续部署即可，不影响上线本身——图标只是
装饰，不是部署是否成功的信号。

如果确实想在当前沙盒里确认一下能不能连通（不是必须步骤），**用
`blade app deploy verify`，不要自己拿响应里的 `service_url` 手动
`curl`**：`service_url`（比如 `http://127.0.0.1:<port>/`）是给宿主机浏览器用的，
当前沙盒是另一个独立容器，`127.0.0.1` 在它自己的网络命名空间里指的是它自己，不是
宿主机，自己拿这个地址 curl 必然 connection refused，跟部署是否成功毫无关系
（`verify_url` 是替换成 `host.docker.internal` 的自测地址，`blade app deploy verify`
会自动使用）。`verify` 不经过域名入口；`status=running` 时直接回执地址，用户若打不开
再查域名 Host 与页面资源。

**不要用 `blade ui --url <地址> --preview` 展示已部署应用的效果，会直接 403**：
`--preview` 走的是 `/api/sessions/{id}/preview-url`，服务端只认"当前沙盒自己转发出来
的端口"（`_session_host_ports`），部署到 Blade OS 的应用是完全独立的另一个容器，端口
根本不在这个白名单里——不管传 `service_url` 还是 `verify_url` 都一样直接 403，换地址
解决不了。`--preview` 是给沙盒里自己起的本地开发服务器（Vite/Express 这类）用的，别拿它
展示部署完的应用。回执用户直接打字告诉他响应里的用户访问地址就行：有 `external_url`
（非空）就报 `external_url`，否则报 `service_url`。这是给用户自己电脑上的浏览器用的地址，
不用换；如果他在对话里点这个链接、选"在浏览器中打开"（那是
当前会话的沙盒浏览器，不是他自己电脑的浏览器）失败了，是前端已知问题，不是这次部署本身
出错，不需要因此重新部署。

**`status` 不是 `running`（比如还在 `pending`/`creating`/`probing`）时该做的是等，不是
重来**：这些是正常的异步转场中间态，隔几秒再 `blade app deploy status` 查一下就行；只有状态
落到 `error` 才需要 `blade app deploy retry`。`blade app deploy verify` 返回 `reachable: false`
但 `status` 已经是 `running`，同样不是失败信号（很可能只是刚起来、健康检查还没
轮到，或者验证的时机比探活窗口早/晚），不要因为这一个信号就断定部署失败去
`down`+`up` 重新构建——这是破坏性操作，会整个重新拉镜像、重新构建、丢正在跑的
容器，比多等几秒昂贵得多（实测踩过：`status` 早就显示 `running` 且服务实际正常，
仅仅因为沙盒自己拿错地址 curl 连不上，就被判定"没部署成功"，接连做了好几轮
`retry`/`stop`+`up`/`down`+`up`，白白重新构建了
好几次镜像，用户看到的是"一直在重新上线、重新启动"）。

**查询/操作请求本身失败（网络超时、Blade OS 返回 5xx）跟"应用没有部署"是两回事**：
前者是 `blade app deploy` 报错退出（能看到具体的 HTTP 状态码和错误信息），后者才是"应用
尚未部署到 Blade OS"这句明确的文案。只有看到后者才可能需要重新 `up`；看到前者
（连不上/服务端错误）只应该重试这次查询本身，不要因此判断部署失败去
`retry`/`down`+`up`。

**接口返回"此会话还没有关联软件工厂项目"**：正常新会话应由平台自动创建并关联空名项目；先
确认是否来自平台自动建项目的入口。只有确认是未关联的旧/直连入口、且当前 Workspace 确实包含需要
保留的历史草稿时，才读取 `project-management` 执行历史草稿补救，完成后再重新执行部署；不要为
正常自动创建入口主动建项目、
不要重试或换个名字硬部署。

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

`stop`/`start`/`retry` 不改变这条判断:`stop`+`up`、`retry` 都只是把原来的路径重新走一遍，
不会绕开或影响内容指纹这层判断，正常按上面「后续管理」列的场景选就行,不需要专门为了
"让改动生效"去凑 down+up。

`blade app deploy down` 用于用户明确要**下线**时——删掉容器、镜像和访问地址，但**数据卷
默认保留 30 天**，期间重新 `up` 会自动找回数据，超期才由后台任务真正回收。**改代码重新
发布不属于这种场景**，不要顺手 down 一下——不丢数据但容器要重建、短暂不可用，直接
`up` 就够了。

用户说"彻底删除/数据也不要了"时要如实告知：`down` 只是下线，数据 30 天内还能找回；
真要立即不可恢复地删，去 Blade OS 网页服务管理页「拆除」弹窗勾选"立即彻底删除数据"。

本文档另外一处讲的是相反场景，别混用：「不要因为误判部署失败就 `retry`/`down`+`up`」
（见「常见问题」）针对的是**把成功的部署误判成失败**去瞎折腾；这里讲的是改代码要重新
发布这个正常场景，两者结论都是"别用 down+up"，方向一致，不冲突。

## 常见问题

- **报错"--container-port 和 --host-port 必须一起提供"**：这两个 flag 是必填的，
  两个都要传，不支持只传一个或都不传（见「触发部署」）。
- **报错端口冲突**（极少见）：重新 `blade app deploy pick-port` 要个新端口再 `up`。
- **`BLADE_API_URL`/`BLADE_API_TOKEN`/`BLADE_SESSION_ID` 未设置**：说明当前不在正常的
  Blade Agent 会话沙盒里执行，不要尝试手动设置这些变量绕过检查。
- **`blade app deploy status` 已经是 `running`，但自己在沙盒里拿 `service_url` 手动 `curl`
  一直 connection refused**：不是部署失败，是自己挑错了字段去连——不要自己从响应
  里挑 `service_url` 还是 `verify_url`，直接用 `blade app deploy verify`，它内部已经用
  对的那个字段连了，见上面「回执用户」那节。`status` 已经是
  `running` 就是成功，`blade app deploy verify` 返回 `reachable: false` 也不是失败信号，
  不要因为这个去 `retry`/`stop`+`up`/`down`+`up`。
- **`change-icon`（或 `up` 带的 `--icon-name`/`--icon-background`）报 422**：图标名/
  背景色不在受控图标库里——重新 `search-icons` 拿最新候选，或跳过图标这步，不影响
  服务本身、不是部署是否成功的信号，同样不要因此 `retry`/`down`+`up`。
- **改完代码重新 `up` 了，但页面上还是老样子**：先看返回里的 `updated_at`/`version`
  有没有跳动，这两种情况处理方式完全不同：
  - **没跳**：这次内容指纹跟上一次算出来是一样的，说明改动没有真的落进这次打包的
    归档里（比如改错了没被打进归档的文件、改动其实没保存/提交），不是 `up` 本身
    没生效；确认归档里确实带着这次改动再重新 `up` 一遍。
  - **跳了，但页面还是老样子**：**不要就此断定"已经生效，只是浏览器缓存"**——
    归档打包的是项目源码本身，`src/` 一改指纹就会变、`version` 就会跳，跟有没有
    先跑构建命令（`pnpm build` 这类）无关；纯前端类应用的 Dockerfile 通常只是把
    构建产物目录（`dist/`/`pb_public` 这类）复制进镜像，不会在构建镜像时自己跑一遍
    项目的前端构建。如果只改了 `src/` 却忘了先重新构建，打包进归档的还是旧的构建
    产物，容器确实换了、`version` 确实跳了，但页面就是不会变——**先确认构建产物
    的时间戳/内容确实比这次源码改动新，再考虑浏览器缓存**。
- **遇到上面这份清单里没有的报错**：先 `blade app deploy logs --tail 200` 拿完整日志，
  照着日志里的真实报错去定位，不要凭猜测直接改代码或反复 `retry`/`down`+`up`——
  这份清单只覆盖已知的几种情况，日志才是唯一权威的排查依据。
