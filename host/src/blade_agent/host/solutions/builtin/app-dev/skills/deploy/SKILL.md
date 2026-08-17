---
name: deploy
description: >-
  当用户明确要求把应用正式上线、长期运行、通过固定地址访问或分享给他人时使用；
  生成独立可构建的 Dockerfile 和 docker-compose 部署清单，交给 Blade OS 完成部署与后续管理。
  只是本地预览、临时调试，或用户还没要求正式上线时不要触发。用户明确提到"应用市场"/
  "应用商店"/"上架"/"让别人也能装这个应用"时，那是 publish skill 的范畴，不是这个。
---

# 部署上线

把当前应用交给 Blade OS 管理成一个独立、长期运行的服务。产出的部署清单必须自包含——不
依赖当前开发沙盒里已经装好的依赖或运行时，Blade OS 会在一个全新的、干净的容器里重新构建
它。你只负责生成部署清单这几个文件；打包、上传、后续管理全部由本 skill 自带的脚本完成。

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

生成部署清单之前，把访问自身服务的地址改成读环境变量（值在第 3 步 compose 的
`environment` 里给），应用要用的数据放进项目目录跟代码一起进归档。上线后别只看页面，
有几个入口就验几个。

踩过的坑：上线后页面显示 533 条记录，同一个应用的命令行工具一条都查不到——工具里写死
了开发端口连不上，退回去读 SQLite 库文件也不在。页面走相对路径看着一切正常，断掉的是
不开浏览器的入口。

还有一个反直觉的点：归档不看 `.gitignore`，`*.db` 照样会被打包进去，真正会把它挡在
镜像外面的是 **`.dockerignore`**。

## 标准流程

### 1. 生成专属 Dockerfile

大多数应用是单个服务，一个 Dockerfile 就够；只有真的需要多个组件独立运行时（比如前端
和后端分开跑、或者还需要一个数据库容器），才为每个组件各写一个 Dockerfile，
`deploy/docker-compose.yaml` 里对应一个 service——不需要提前专门判断"单容器还是多容器"，
分析项目实际有几个需要独立运行的组件，直接照着写就行。

**Dockerfile 统一放在 `deploy/` 下**（比如 `deploy/Dockerfile`，多个就 `deploy/Dockerfile.web`
这样区分），跟 `docker-compose.yaml`/`meta.yaml` 放一块；下面的 `COPY . .` 拷的是**整个
项目**（`server/`、`client/`、`node_modules/` 等都在内），不是 `deploy/` 目录自己那几个
文件——第 3 步 `docker-compose.yaml` 的 `build.context` 要写 `..` 才能跟这个对上，别写
成 `.`（原因见第 3 步）。

**先要一下沙盒镜像标签，Dockerfile 里的 `FROM` 用它，不要用 `node:xx`/`python:xx`
这类要另外拉取的官方镜像**：

```bash
bash .agents/skills/deploy/scripts/deploy.sh sandbox-image
```

返回 `{"image": "<镜像地址:标签>"}`——这就是当前会话沙盒本身用的镜像，里面已经装好
Node/Python 等常见运行时。Blade OS 和沙盒本来就共享同一台宿主机的 docker socket，这个
镜像启动会话就必须已经缓存在本地，`FROM` 它不需要额外联网拉取，离线/内网隔离环境下
也能正常构建——这是比 `FROM node:xx`/`FROM python:xx`(需要另外联网拉取、且离线环境
完全不可控)更稳妥的默认选择。除非用户明确要求用官方精简镜像，否则都按这个来。

**Node 项目不用重新装依赖，`node_modules` 直接跟着归档一起打包、Dockerfile 里直接
`COPY` 复用，不要再写 `RUN npm ci`/`npm install`**：Dockerfile 现在 `FROM` 的是跟当前
沙盒同一个镜像（见上一步），沙盒里已经装好的 `node_modules` 拿来就能用，跳过重装既不用
联网、也更快。`.dockerignore` 只需要排除 `.git` 这类无关内容即可，**不要**排除
`node_modules`。

**原生模块(`better-sqlite3`/`sharp`/`bcrypt` 这类,`pnpm install`/`npm install` 输出里
会有一行 `Ignored build scripts: xxx`)是否编译好了,`deploy.sh up` 打包前会自动检查、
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
bash .agents/skills/deploy/scripts/deploy.sh pick-port
```

返回 `{"port": <数字>}`——这是这台宿主机当前真正空闲的端口（真实探测，不是瞎猜），
拿到之后直接写进 `deploy/docker-compose.yaml` 的 `ports` 字段。**不要自己随手挑一个数字**
（比如 8080/8888/9090 这类常见端口大概率已经被别的服务占用，实测报过冲突）。

同一个项目重新部署时继续复用同一份 compose 里已经写的端口（保持访问地址
不变），不用重新 `pick-port`；只有第一次部署或者明确要换端口时才需要重新要一个。

### 3. 生成 deploy/docker-compose.yaml

只使用下列字段，其余字段(`extends`/`profiles`/`configs`/`secrets`/`healthcheck`/
`labels`/`env_file`/`deploy`等)一律不支持，写了会被直接拒绝：

`build`(`context`+`dockerfile`)/`image`/`container_name`/`command`/`environment`/
`ports`/`volumes`/`depends_on`/`restart`/`networks`。

**`context` 必须写 `..`，不能写 `.`**：`docker-compose.yaml` 固定放在 `deploy/` 下，
`context`/`dockerfile` 都是相对它自己所在目录（`deploy/`）解析的——写 `.` 意味着构建
上下文是 `deploy/` 目录本身，只有 `docker-compose.yaml`/`meta.yaml`/`Dockerfile` 这三个
文件，第 1 步 Dockerfile 里的 `COPY . .` 会只拷到这三个文件，`server/`/`node_modules/`
等整个项目源码全部拷不进去，容器起来后直接找不到入口文件（实测踩过：探活失败、`deploy.sh
logs` 报"容器不存在"，排查半天才发现是这里写错了）。写 `..` 才是"项目根目录"（`deploy/`
的上一级），配合 `dockerfile: deploy/Dockerfile`，才跟第 1 步 `COPY . .` 拷整个项目的
预期对得上：

```yaml
services:
  app:
    build:
      context: ..              # 项目根，不是 deploy/ 自己——见上面的强调
      dockerfile: deploy/Dockerfile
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

### 5. 挑一个图标

应用上线时要从 Blade OS 受控的图标库里挑一个语义贴切的图标，展示在用户桌面和
应用市场——这是标准步骤，不是可有可无的装饰，**即使前面几步遇到报错、重试折腾了
几轮，也不要因为想尽快跑通部署就把这一步漏掉**。只有图标名/背景色确实被服务端
拒绝（422，多半是这份列表过期了）这种选不出来的情况，才跳过继续部署——这时
Blade OS 会按应用名自动生成一个兜底图标（不报错，只是不一定精确贴题），是兜底
手段，不是默认路径。

事后想换一个更贴切的图标，**不需要重新走 `deploy.sh up`**（那样等于为了换个图标
白白重新构建一次容器，跟本文档「不要因为不确定的问题就 down+up 重新构建」的原则
矛盾）——用 `deploy.sh change-icon --icon-name "<图标名>" --icon-background "<背景色>"`
单独换，不影响服务运行状态，立即生效，桌面和应用市场同步更新。

从下面的图标库里，根据应用的实际用途选一个语义上最贴切的 `<图标名>`，再配一个
`<背景色>`（纯装饰，不影响识别，随便挑一个看着协调的即可）：

**背景色**：`ocean`、`sunset`、`violet`、`forest`、`rose`、`amber`、`slate`、
`teal`、`indigo`、`crimson`

**图标库**（按类目分组，选其中一个 `<图标名>`）：

- 办公效率：calendar, clipboard-check, file-text, mail, users, plane, clock, calendar-event, checklist, notebook, printer, phone, video, presentation, bell, bookmark, archive, inbox, send, certificate, alarm, calendar-month, calendar-time, id-badge, signature, paperclip, mailbox, note, notes, timeline, speakerphone, coffee, desk, contract, address-book, clipboard-list, clipboard-text, headset, device-desktop, qrcode, file-check, layout-kanban, layout-list, adjustments, volume, folder-open, clipboard-data
- 业务系统：briefcase, building, shopping-cart, wallet, package, receipt, credit-card, coin, cash, file-invoice, truck, building-store, building-bank, users-group, scale, target, report-money, shopping-bag, basket, building-warehouse, building-factory, building-skyscraper, buildings, cash-banknote, cash-register, discount, currency-dollar, percentage, award, trophy, gift, businessplan, moneybag, coins, tax, building-community, building-estate, premium-rights, gift-card, stairs, license, umbrella
- 数据看板：chart-bar, chart-pie, database, table, trending-up, chart-line, chart-dots, chart-area, chart-histogram, report, list-numbers, filter, gauge, chart-candle, sum, chart-donut, activity, analyze, chart-arcs, chart-bubble, chart-scatter, chart-radar, chart-funnel, chart-treemap, chart-sankey, chart-infographic, report-analytics, presentation-analytics, chart-column, trending-down, chart-cohort, chart-circles, database-export, database-import, affiliate, table-export
- 智能体应用：robot, sparkles, message-circle, network, brain, bulb, wand, ghost, message-chatbot, atom, cpu, eye, microphone, messages, rocket, bolt, fingerprint, face-id, language, scan, scan-eye, augmented-reality, vocabulary, robot-face, message-dots, aperture, hexagon-3d, chess, chess-knight, wave-sine, flask, test-pipe, microscope, planet, math-function, calculator, function, abacus, variable, vector-triangle, math-symbols
- 开发工具：code, terminal, git-branch, server, cloud, settings, bug, git-commit, git-merge, git-pull-request, api, webhook, key, lock, binary, tool, terminal-2, sql, json, html, brackets, regex, command, container, cloud-computing, source-code, versions, server-bolt, server-cog, world-www, topology-star, device-laptop, template, sitemap, git-fork, file-diff, router, stack, file-code, database-cog, git-compare
- 军事/国防：ship, submarine, tank, radar, radar-2, drone, anchor, binoculars, crosshair, satellite, helicopter, parachute, military-award, military-rank, target-arrow, antenna, bomb, shield-checkered, flag-2, building-fortress, building-castle, fence, barrier-block, map-shield, antenna-bars-5, shield-lock, helicopter-landing, route-scan, focus-2, device-cctv, alert-triangle, world-pin
- 其他：apps, grid-dots, folder, search, shield, puzzle, home, flag, map, compass, camera, palette, music, book, world, layout-grid, cube, share, link, wifi, bluetooth, battery, plug, barcode, radio, rss, location, gps, route, device-mobile, device-tablet, photo, movie, brush, device-tv, browser, typography, recycle, leaf, droplet, sun, moon, temperature

这份目录跟 Blade OS 那边保持同步维护——如果发现某次调用因为图标名/背景色不合法
被拒绝（`deploy.sh up` 报 422），大概率是这份列表过期了，跳过这一步（不传
`--icon-name`/`--icon-background`）继续部署即可，不影响上线本身。

### 6. 触发部署

```bash
bash .agents/skills/deploy/scripts/deploy.sh up --title "<展示名>" \
  --icon-name "<图标名>" --icon-background "<背景色>"
```

- 应用身份跟着当前软件工厂项目走，没有 `--app-name` 这个参数（不是可选，是压根
  不存在）：同一个项目重新执行 `up` 永远是「重新部署」（保留访问地址和数据）——
  一个项目只对应一个应用，想部署新的独立应用要开新的项目/会话，不是在同一个
  会话里换个名字。展示名字服务端一律用当前软件工厂项目自己的名字，不需要传。
- 展示名字（Blade OS 服务管理页面看到的名字）默认就是项目名，不需要额外处理。只有
  用户明确要求"这次上线用一个不一样的展示名字"时才传 `--title "<展示名>"`；用户要求
  的是"重命名这个项目"本身，走 project-management 的重命名能力，不要传 `--title`——
  重命名之后下次执行 `up` 会自动带出新的项目名，不需要在这里手动同步。
- 默认在当前工作目录（`deploy/` 所在的项目根）下操作；如果 `deploy/` 不在当前目录，加
  `--app-dir <绝对路径>` 指定。
- 这个脚本内部回调的是 blade-agent server 自己的接口（用沙盒里现成的
  `$BLADE_API_URL`/`$BLADE_API_TOKEN`，跟 `blade` 命令行同一套凭证），不会、也不能直接
  连 Blade OS——转发和鉴权都在 server 端完成，脚本和沙盒都碰不到 Blade OS 的密钥。

### 7. 回执用户

命令成功会返回 JSON，包含 `service_url`（可能暂时为空，Blade OS 还在异步构建/启动）、
`verify_url`、`status` 和 `archive_path`。把 `service_url` 告诉用户；`archive_path`（形如
`deploy/<slug>.zip`）是这次上传给 Blade OS 的归档在项目里的一份副本，出现在"项目文件"
面板里，用户可以自己下载去手动部署——项目本身被删除时这份文件会一起消失，不需要单独清理，
不必特意提醒用户去删。如果响应是错误（比如端口冲突、compose 字段不支持），把报错信息转述给
用户并按对应步骤修正后重试。

**`status` 字段是判断部署是否成功的唯一权威依据，`running` 就是成功，不要再自己找别的
方式二次确认**——`deploy.sh up`/`deploy.sh status` 返回 `running`，说明 Blade OS 自己的
探活已经通过了，直接把 `service_url` 回执给用户就完事，不需要、也不应该再自己
`curl`/`retry`/`stop`+`up`/`down`+`up` 折腾一遍去"确认"。

如果确实想在当前沙盒里确认一下能不能连通（不是必须步骤），**用
`deploy.sh verify`，不要自己拿响应里的 `service_url` 手动
`curl`**：`service_url`（比如 `http://127.0.0.1:<port>/`）是给宿主机浏览器用的，
当前沙盒是另一个独立容器，`127.0.0.1` 在它自己的网络命名空间里指的是它自己，不是
宿主机，自己拿这个地址 curl 必然 connection refused，跟部署是否成功毫无关系
（`verify_url` 才是同一个地址换算成 `host.docker.internal` 之后、沙盒自己能连到
的版本——`deploy.sh verify` 内部已经自动用了这个字段，不需要你自己从响应里挑
该用哪个字段去连）。

**不要用 `blade ui --url <地址> --preview` 展示已部署应用的效果，会直接 403**：
`--preview` 走的是 `/api/sessions/{id}/preview-url`，服务端只认"当前沙盒自己转发出来
的端口"（`_session_host_ports`），部署到 Blade OS 的应用是完全独立的另一个容器，端口
根本不在这个白名单里——不管传 `service_url` 还是 `verify_url` 都一样直接 403，换地址
解决不了。`--preview` 是给沙盒里自己起的本地开发服务器（Vite/Express 这类）用的，别拿它
展示部署完的应用。回执用户直接打字告诉他 `service_url` 就行（这是给用户自己电脑上的
浏览器用的地址，是对的，不用换）；如果他在对话里点这个链接、选"在浏览器中打开"（那是
当前会话的沙盒浏览器，不是他自己电脑的浏览器）失败了，是前端已知问题，不是这次部署本身
出错，不需要因此重新部署。

**`status` 不是 `running`（比如还在 `pending`/`creating`/`probing`）时该做的是等，不是
重来**：这些是正常的异步转场中间态，隔几秒再 `deploy.sh status` 查一下就行；只有状态
落到 `error` 才需要 `deploy.sh retry`。`deploy.sh verify` 返回 `reachable: false`
但 `status` 已经是 `running`，同样不是失败信号（很可能只是刚起来、健康检查还没
轮到，或者验证的时机比探活窗口早/晚），不要因为这一个信号就断定部署失败去
`down`+`up` 重新构建——这是破坏性操作，会整个重新拉镜像、重新构建、丢正在跑的
容器，比多等几秒昂贵得多（实测踩过：`status` 早就显示 `running` 且服务实际正常，
仅仅因为沙盒自己拿错地址 curl 连不上，就被判定"没部署成功"，接连做了好几轮
`retry`/`stop`+`up`/`down`+`up`，白白重新构建了
好几次镜像，用户看到的是"一直在重新上线、重新启动"）。

**查询/操作请求本身失败（网络超时、Blade OS 返回 5xx）跟"应用没有部署"是两回事**：
前者是 `deploy.sh` 报错退出（能看到具体的 HTTP 状态码和错误信息），后者才是"应用
尚未部署到 Blade OS"这句明确的文案。只有看到后者才可能需要重新 `up`；看到前者
（连不上/服务端错误）只应该重试这次查询本身，不要因此判断部署失败去
`retry`/`down`+`up`。

**接口返回"此会话还没有关联软件工厂项目"**：说明当前会话不在任何项目下，先读取
`project-management` 建好项目再重新执行部署——不要重试、也不要换个名字硬部署。

## 后续管理

用户在对话里提出下列诉求时，直接调用脚本对应子命令，不需要重新走一遍生成流程：

- "现在什么状态" → `bash .agents/skills/deploy/scripts/deploy.sh status`
- "看下日志" → `bash .agents/skills/deploy/scripts/deploy.sh logs --tail 200`
- "停用" → `deploy.sh stop`（保留容器和数据，停止运行）
- "重新上线/重启" → `deploy.sh start`；如果之前状态是异常/失败，用 `deploy.sh retry`
- "下线/删掉" → `deploy.sh down`（彻底删除容器、卷、访问地址）
- "换个图标"/"图标不太贴切，换一个" → `deploy.sh change-icon
  --icon-name "<图标名>" --icon-background "<背景色>"`（见上面第 5 步的图标目录挑；
  不需要重新 `up`，不影响服务运行状态）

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
- **`deploy.sh status` 已经是 `running`，但自己在沙盒里拿 `service_url` 手动 `curl`
  一直 connection refused**：不是部署失败，是自己挑错了字段去连——不要自己从响应
  里挑 `service_url` 还是 `verify_url`，直接用 `deploy.sh verify`，它内部已经用
  对的那个字段连了，见上面「回执用户」那节。`status` 已经是
  `running` 就是成功，`deploy.sh verify` 返回 `reachable: false` 也不是失败信号，
  不要因为这个去 `retry`/`stop`+`up`/`down`+`up`。
- **`deploy.sh change-icon`（或 `up` 里带的 `--icon-name`/`--icon-background`）报
  422**：图标名/背景色不在当前受控图标库里，大概率是 SKILL.md 这份列表过期了——
  跳过图标这一步（`up` 不传这两个参数，或者放弃这次 `change-icon`）即可，不影响
  服务本身；不要因为这个失败去 `retry`/`stop`+`up`/`down`+`up`，图标只是装饰，
  不是部署是否成功的信号。
