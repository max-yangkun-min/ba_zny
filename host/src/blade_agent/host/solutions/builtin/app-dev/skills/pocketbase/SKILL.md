---
name: pocketbase
description: >-
  应用需要后端（保存数据、账号登录、上传文件或多端实时刷新），而用户没有指定用什么后端时使用：
  沙盒内置的 PocketBase 单文件就覆盖数据表、账号、文件和实时订阅，
  比现搭一套更快，也更不容易在权限、持久化上出错。
  用户已经点名要用别的后端，或者要对接现成接口时，不要使用。
metadata:
  blade_builtin: false
---

# 用 PocketBase 给应用配后端

需要 `ui`、`ports` 或 `history` 等平台目录内的能力时，先用 `lazy_tool_inspect` 查看目录中的具体工具（例如 `platform:ui/show`），再用 `lazy_tool_run` 按 schema 调用。应用上线、PocketBase 等未迁移能力仍按本 Skill 使用 CLI。


沙盒已内置 `pocketbase`（单文件后端：数据表、账号登录、文件存储、实时订阅、admin 后台）。
当应用需要"存数据 / 登录 / 传文件 / 实时"，而用户没有指定用什么后端时，用它给应用配一个自带的后端；每个应用一套，数据互不相通。
用户已经点名要用别的后端，或者要对接现成接口时，按用户说的做，不要改用 PocketBase。
快速路径必须从第一份可操作成果开始接入 PocketBase，不能用静态页面冒充可持久化应用。

## PocketBase 能做什么（能力清单 + 怎么用）

一个 PocketBase 实例就覆盖了一个业务应用后端要的绝大多数能力，下面是全部工具箱（前端调用统一用 `pb = new PocketBase(location.origin)`）：

- **结构化数据表（增删改查）**：建 base 类型表，字段类型有 text / number / bool / date / select / json / relation / file / editor(富文本) 等。用 `pb.collection("表").getFullList() / getOne(id) / create(data) / update(id,data) / delete(id)`。
- **过滤 / 排序 / 分页**：`pb.collection("表").getList(1, 20, { filter: 'amount > 100 && status="paid"', sort: '-created' })`。filter 支持 `= != > >= < <= ~(模糊) !~ && || ()`。
- **关系 + 联表（expand）**：relation 字段关联另一张表；查询加 `{ expand: "owner" }`，结果里 `record.expand.owner` 就是关联记录。
- **用户账号与登录**：auth 类型表 = 一套独立用户体系。注册 `pb.collection("users").create({ email, password, passwordConfirm })`；登录 `authWithPassword(id, pwd)`；角色/权限靠自定义字段（如 `is_admin`）+ 访问规则表达。
- **第三方登录（OAuth2）**：`pb.collection("users").authWithOAuth2({ provider: "google" })`，需先在 `/_/` 后台配 provider。
- **文件上传 / 下载**：file 字段。上传时 SDK 直接传浏览器 File 对象（`create({ ..., receipt: fileObj })`）；下载用 `pb.files.getURL(record, filename)`；图片要缩略图加 `{ thumb: "100x100" }`。
- **多端实时订阅**：`pb.collection("表").subscribe("*", e => { e.action /* create|update|delete */; e.record })`，数据变了多端自动刷新；`pb.collection("表").unsubscribe()` 取消。
- **访问规则（权限）**：每表 list/view/create/update/delete 五条规则 + auth 表的 manageRule，后端强制执行。详见下面「权限」节。
- **批量操作（事务）**：`/api/batch` 一个请求里做多条增删改，要么全成功要么全回滚（需在 `/_/` 设置里开启 Batch API）。
- **SQL 视图表**：type=view 的只读表，用一段 SQL 定义（做聚合/报表/联表统计），之后像普通表一样查。
- **后端扩展（pb_hooks，不用改 Go 不用重编译）**：在 `pb_hooks/` 下写自定义接口（`routerAdd`）、事件钩子（`onRecordCreate` 等做服务端校验/联动）、定时任务（`cronAdd`）。**文件名必须以 `.pb.js` 结尾**（如 `pb_hooks/leads.pb.js`）——PocketBase 只加载这个后缀，普通 `.js` 会被静默忽略（进程正常启动、日志不报错、路由永远 404）。默认开着热重载，改动 `.pb.js` 文件后几秒内自动生效（`.pb/pocketbase.log` 会打印 `changed, restarting...`），一般不需要重启；路由不生效时先查文件名后缀，再看 `.pb/pocketbase.log` 有没有语法错误。
- **静态托管前端**：前端构建产物放 `pb_public/`，PocketBase 直接托管这些文件；生产环境默认单容器，PocketBase 自己同时对外提供前端和 API，不需要额外反向代理（见下面「发布」第 5 步）。
- **admin 后台**：`/_/`，超管登录后可视化管表、看数据、配规则、配 SMTP/OAuth、看日志。
- **备份 / 恢复**：`POST /api/backups`（运行中在线一致备份，含数据 + 上传文件）、`.../{key}/restore`（需超管）。
- **邮件（验证/找回/邀请）**：需要在后台配 SMTP。离线无邮件通道时，改走"管理员建号 / 管理员重置密码"，别给用户呈现走不通的"邮箱找回"。

需要具体字段选项、rule 写法、SQL 视图语法时，打开 `/_/` 后台对着建最直观。

## 目录约定（发布时靠它，务必遵守）

在应用目录下用固定布局：

```
应用目录/
├── pb_public/       前端构建产物（PocketBase 直接托管，和 API 同源同端口）
├── pb_migrations/   数据表结构（随代码走，发布靠它重建结构）
├── pb_data/         运行数据：记录、上传文件、账号（不进代码库、不打进发布包）
└── deploy/          发布清单（Dockerfile + docker-compose.yaml + meta.yaml，按 deploy skill 的标准流程生成）
```

## 标准流程

1. **起后端（开发期）**：在项目目录下**一条命令搞定**——`blade pocketbase` 自动挑空闲端口、建好 `pb_data/pb_migrations/pb_public`、生成管理员、后台起 PocketBase（开着 automigrate，改表自动写迁移到 `pb_migrations/`）：
   ```bash
   blade pocketbase start     # 幂等；一个沙盒里多个项目各起各的，端口互不冲突（别名 blade pb）
   blade pocketbase url       # 打印本项目 PocketBase 地址（给 Vite 代理用）
   blade pocketbase status    # 看本项目是否在跑；blade pocketbase stop 停本项目这一份
   blade pocketbase ls        # 跨项目总览：本沙盒所有项目的实例；stop --all 一键全停
   ```
   **别再手写 `pocketbase serve --http=8090`**（写死端口，多项目会撞车），也别手动 `superuser create`——端口、目录、管理员都由 `blade pocketbase` 管好。

2. **设计数据表**：用 `blade pocketbase token` 直接拿本项目的管理 token 建表（**免去手动登录、免把 token 存 `/tmp` 来回倒**），或用 admin 后台点。开着 automigrate，建/改表**自动生成迁移**到 `pb_migrations/`——**提交这些迁移文件**，它是结构唯一来源，空环境 `pocketbase migrate up` 就能重建。
   ```bash
   TOKEN=$(blade pocketbase token)   # 本项目管理 token
   B=$(blade pocketbase url)
   curl -s -X POST "$B/api/collections" -H "Authorization: Bearer $TOKEN" \
     -H 'Content-Type: application/json' -d '{ ...表定义... }'
   ```
   要批量建表就写**一个**幂等脚本（一次拿 token、按依赖顺序建、relation 字段直接用建表返回的 id），别搓一堆脚本 + 把 token/collection ID 落 `/tmp` 中转。
   新实例可能已经有默认 `users` auth 表：建表脚本应按字段名补齐业务字段和访问规则，别因为表已存在就跳过；若此前已建了演示账号，还要把缺失的 `role` 等业务字段补到**现有记录**。演示数据脚本应逐条查找或更新，不要因发现第一条工单就跳过整批数据。最后用不同角色实际登录、查询业务表，验证规则和数据。
   写入 `pb_hooks/*.pb.js` 后，先等热重载完成并确认日志无语法错误，再执行依赖钩子的初始化脚本；钩子负责补必填字段时，初始化前尤其要确认钩子已加载。

   **`created`/`updated` 不会自动加上，必须显式声明**（当前项目用 `pocketbase --version` 核对服务端版本；经
   `POST /api/collections` 建的 base 表，不像后台点出来的那样自带这两个系统字段）：漏了
   它们，`getFullList()`/`getList()` 默认的 `sort:'-created'` 直接报 400，前端读
   `record.created` 永远是 `null`（`new Date(null)` 是 `Invalid Date`，界面上显示成
   `NaN`/空白——这个坑已经在不止一个项目里重复出现过）。建表请求的 `fields` 数组里带上：
   ```json
   { "name": "created", "type": "autodate", "system": true, "onCreate": true, "onUpdate": false },
   { "name": "updated", "type": "autodate", "system": true, "onCreate": true, "onUpdate": true }
   ```
   如果表已经建好、已经有数据才发现漏了：补上这两个字段后，历史记录这两列仍是空的，
   且这些记录真实的创建时间已经无法找回——**不要为了让页面不再显示空白就直接编一个
   值写回数据库**，那样呈现的是编出来的假历史，比显示"未知"更误导人。这些历史记录
   要不要紧、能不能接受一直空着、还是有其他可信时间来源可以带入，需要用户决定，
   不是能替他们拍板的事。

3. **接前端（离线）**：沙盒已烘焙并校验 PocketBase **JavaScript SDK** `pocketbase@0.27.0` 的本地
   tarball。先把它复制到项目 `vendor/`，再用相对路径安装；别访问 registry、别引 CDN：
   ```bash
   mkdir -p vendor
   cp /opt/blade/offline-npm/pocketbase-0.27.0.tgz vendor/
   npm install ./vendor/pocketbase-0.27.0.tgz
   # pnpm 项目可改用：pnpm add ./vendor/pocketbase-0.27.0.tgz
   ```
   **地址铁律：前端一律用同源 `location.origin`，绝不硬编码任何地址（尤其别写死宿主机/局域网 IP 如 `http://192.168.x.x:8090`）。** 写死地址发布后会连错后端。
   ```js
   import PocketBase from "pocketbase"
   const pb = new PocketBase(location.origin)  // 永远同源，不要传具体 IP/端口
   await pb.collection("appusers").authWithPassword(email, password)
   const items = await pb.collection("expenses").getFullList()
   ```
   **为什么同源能成立**：发布时 PocketBase 自己同时监听并托管前端产物（`pb_public`）和 API，天然同源，不需要额外反向代理；开发期前端在 Vite dev server、PocketBase 在 `blade pocketbase` 分配的**动态端口** → 给 Vite 配代理，**target 从 `.pb/instance.json` 读端口，别写死**：
   ```ts
   // vite.config.ts
   import { defineConfig } from "vite"
   import { existsSync, readFileSync } from "node:fs"
   const pbPort = existsSync(".pb/instance.json")
     ? JSON.parse(readFileSync(".pb/instance.json", "utf8")).port : 8090
   export default defineConfig({
     server: {
       host: "0.0.0.0",
       // 先用 `lazy_tool_run` 的 `platform:ports/acquire` 申请开发端口，再填入 server.port；被占用时不要换号。
       strictPort: true,
       // 沙盒端口只经平台鉴权网关访问，允许网关域名的 Host 与 HMR Origin。
       // 同样的配置需同步起步骨架 vite.config.ts。
       allowedHosts: true,
       proxy: {
         // 同时接了 intelligent-app/connect-blade-agent-frontend skill 的 SDK 登录
         // 跳转时必须加这条、且排在下面通用 "/api" 规则前面：SDK 弹窗打开的是
         // <BA_URL>/api/auth/sdk/authorize，也落在 "/api" 前缀下，不单独转发的话
         // 会被下面这条通用规则接住转给 PocketBase——PocketBase 对这个路径一无
         // 所知，授权弹窗表现为空白页/404。没接这个 skill 就不用加。
         "/api/auth": { target: process.env.BLADE_API_URL, changeOrigin: true },
         "/api": { target: `http://127.0.0.1:${pbPort}`, changeOrigin: true, ws: true },
         "/_":   { target: `http://127.0.0.1:${pbPort}`, changeOrigin: true },
       },
     },
   })
   ```
   `/api/realtime`（SSE）也走 `/api` 这条代理（`ws: true` 一并覆盖）。配了代理后，开发和发布都用 `location.origin`，全程不写死地址。

4. **权限验收（必须由你根据本应用生成）**：
   - 先运行 `blade db audit`。它只拦截 PocketBase 明确公开、canonical 宽权限、
     未保护文件等**确定性高危配置**，不会解释任意自定义 rule，也不能证明应用权限正确。
   - 根据本应用的 collection、角色和允许动作，生成可重复执行的权限矩阵脚本
     （放在项目的 `scripts/` 或测试目录）。至少准备匿名身份、普通用户 A、普通用户 B；
     应用有管理员角色时再准备管理员，并为 A/B 各建一条归属记录。
   - 用真实 HTTP 或 SDK 请求覆盖每张业务表的 list/view/create/update/delete：验证匿名访问，
     A 的合法操作，A 对 B 数据的读取/修改/删除，伪造 owner 创建、转移 owner，以及普通成员
     修改管理员/角色/权限字段；管理员只能获得产品需求明确授予的额外能力。
   - 同时断言响应数据，不要只断言状态码。PocketBase 的 list rule 不命中通常返回
     `200 + 空集`，create 不命中通常为 400，view/update/delete 不命中通常为 404。
   - schema、rule 或角色变化后重跑；`blade db audit` 和完整权限矩阵都通过，才可交付或发布。

5. **发布**：**先把前端构建进 `pb_public`**（`vite build --outDir pb_public`）。跟 deploy skill
   「标准流程」一致，走参数化流程——`docker-compose.yaml`/`meta.yaml` 不用手写也不用管，哪怕
   软件工厂起步骨架带出来这两个文件，也不用替换里面的占位符（参数化流程不采信它们，会被
   直接覆盖生成）。项目如果是从软件工厂起步骨架起步的，`deploy/Dockerfile`/`entrypoint.sh`
   已经按下面这套 PocketBase 单容器规范预置好了（含超管账号随机密码认领，见下面「默认单容器」），
   只需要把 `Dockerfile` 里的 `__SANDBOX_IMAGE__` 换成 `blade app deploy sandbox-image` 的
   返回值；其余按 deploy skill「触发部署」一节走 `blade app deploy up`：`--container-port`
   传容器内监听端口、`--host-port` 传 `blade app deploy pick-port` 的返回值、`--persist-path
   /app/pb_data` 挂持久卷（跟骨架 compose 原来声明的卷名一致，不会因为切换流程丢失已有数据），
   **不要传 `--command`**（见下面「默认单容器」，让 `entrypoint.sh` 自己接管启动逻辑）。目录里
   没有这几个文件（从零起步、或用户指定了其他技术栈）时，才按 `deploy` skill 的标准流程从头
   生成——具体步骤见 deploy skill，这里只写 PocketBase 特有的部分。

   ### ⚠️ 默认单容器，不要为了拦截管理端另起反代容器（务必遵守）

   **PocketBase 自己同时对外提供前端静态文件和业务 API，一个容器、一个进程就够**：容器内启动命令用
   `pocketbase serve --http=0.0.0.0:<容器内端口> --publicDir=/app/pb_public --indexFallback --dir=/app/pb_data --migrationsDir=/app/pb_migrations`，
   这个容器内端口就是上面「发布」第 5 步传给 `--container-port` 的那个值，由参数化流程直接映射
   对外，不用手写 `docker-compose.yaml` 的 `ports`。`--publicDir` 托管前端产物，`--indexFallback`
   保证 SPA 路由可用，前端和 API 天然同源同端口。

   **不要为了"用反向代理挡住 `/_/`、`_superusers` 等管理面"而引入 nginx/独立反代容器或多容器 compose——这条路在当前平台走不通，不要重新纠结**：沙盒镜像不带 nginx，Dockerfile 里临时装 nginx 需要联网，离线沙盒里基本装不上；就算装上，也没有平台侧现成的多进程 supervisor 模板去可靠编排"反代+PocketBase"两个进程。反复来回在"单容器直接暴露管理面"和"多容器上反代"之间摇摆本身就是浪费——按下面的方式接受单容器、把风险收敛在密码强度上即可。

   代价是管理端和业务 API 同端口对外，没有反代帮你挡：**用一个随机生成的高强度 superuser 密码顶上**
   （部署入口脚本里生成，绝不写进前端代码、绝不发给最终用户、绝不烘焙成固定值/弱密码——不这么做的话
   谁先访问 `/_/` 谁就能通过 PocketBase 首次启动的设置向导拿到管理员权限，是真实复现过的风险，
   不是理论上的）。**这不是一句可以口头记住、每次现场重新写的提醒，是必须落地成 `deploy/entrypoint.sh`
   的具体代码**——从起步骨架起步的项目这个文件已经写好（见上面「发布」），照抄它的写法（先
   `pocketbase superuser upsert admin@example.com "$(随机生成的密码)" --dir=/app/pb_data` 认领账号，
   再 `exec pocketbase serve ...`）；不是从这份骨架起步、需要自己新写 `Dockerfile` 的项目，也要
   照这个模式补一份 `entrypoint.sh`，不要让 `CMD` 直接裸跑 `pocketbase serve`。这是当前平台条件下
   唯一验证可行、也是默认可接受的权衡；如果应用的业务数据本身高度敏感（比如真实医疗、财务数据），
   管理端跟着业务 API 一起暴露是否可接受，要跟用户明确后再定，不要自己默默拍板。

   `/app/pb_data` 由上面「发布」第 5 步的 `--persist-path` 挂成持久卷（不用手写 `docker-compose.yaml` 的 `volumes`）；**不用你手动处理排除**——`pb_data`（含 backups）和 `.pb`（本地实例元信息、超管凭据）不读 `.dockerignore`（那只影响本地手动 `docker build`），`blade app deploy up` 打包上传给 blade-os 走的是另一条归档路径，平台侧已经把这两个目录列进强制排除名单，不会带进部署归档。
   > **发布前必查:前端别把 `pb_public` 留空。** 开发期前端跑在 Vite dev server,发布必须 `vite build` 到 `pb_public`,否则线上没有前端。

   **除了 PocketBase 还需要一个自建后端时**（比如独立的 API 网关/Python 服务）：跟 deploy skill 的规则一致——**平台目前只支持发布一个对外访问入口**（`service_url`/`public_url` 是单个字段，发布域名代理也只转发一个端口），"需要被浏览器直接访问"的容器/端口只能有一个。**默认做法是让自建后端只监听 `127.0.0.1`（不在 `docker-compose.yaml` 的 `ports` 里单独声明映射），跟 PocketBase 在同一个容器里跑成两个进程**（入口脚本用纯 shell 拉起两个进程、转发 SIGTERM、任一进程退出就跟着退出，写法见 deploy skill「平台目前只支持发布一个"对外访问入口"」一节的示例脚本——**不要用 `tini`/`dumb-init`，沙盒镜像里没装**）。PocketBase 继续对外监听自己那一个端口，但 PocketBase **不会自动把某个路径转发给同容器里的另一个进程**，浏览器请求光靠"同一个容器""同一个端口"这两点凑不出真实的路由——需要在 `pb_hooks/` 下用 `routerAdd` 给自建后端要用的路径前缀（比如 `/custom-api/`）注册一条自定义路由，handler 里用 `$http.send` 转发到 `127.0.0.1:<自建后端端口>` 对应路径、再把状态码和响应体原样传回浏览器，这样浏览器发到 PocketBase 端口的请求才能真正落到自建后端；不要假设"同容器就自动同源可达"。不要给自建后端单独开一条对外端口映射：单独映射出去的端口，从这个应用真正对外的访问地址（域名/应用市场链接）根本连不到，只有直接拿到部署主机的内网地址才连得上，普通终端用户走不到这条路，跟"能连上但平台不管"完全是两回事——那个端口按现在的部署拓扑压根就没有对外通路。

   真的绕不开要给自建后端一个独立公网端口（比如体量大需要单独扩缩容、技术栈必须完全隔离）时，**当前平台没有支持这个的机制**——只支持单容器、一个对外入口，不存在"多 Dockerfile/多 service"这条路（那条手写 compose 的旧流程已经去掉）。如实把这个限制讲给用户，不要试图绕过去，也不要自己默默拍板当成能做。

   **对外地址**：PocketBase 自己的业务 API、以及走默认做法（同容器内转发）的自建后端，都用同源相对路径或 `location.origin`，不要各写各的源——当前平台不支持给自建后端单独开一个独立公网端口，不会出现需要写死端口的场景。

## API 与鉴权

PocketBase **没有 openapi.json，也没有 /docs/Swagger**。API 是"每张表一套固定 REST"，知道表名就知道全部端点。

**两个独立鉴权体系，别混**：

- **超级管理员**（`_superusers`）：开发期你自己用——管理实例、建表、进 `/_/` 后台。全权，绕过所有访问规则。
- **应用用户**（你建的 auth 类型表，如 `users`）：应用最终用户登录，受表的访问规则限制。全新实例只有 `_superusers`，没有应用用户表，要先建 auth 表并建账号才有"用户登录"。

**登录拿 token → 之后带 token 调用**：
```
POST /api/collections/<账号表>/auth-with-password
  body: {"identity":"<邮箱或用户名>","password":"..."}
  →     {"token":"<JWT>","record":{...}}
```
之后每个请求带 `Authorization: Bearer <token>`（v0.39.7 实测 Bearer 前缀可用）。token 会过期，用 `POST /api/collections/<账号表>/auth-refresh`（带旧 token）换新。登录失败返回 `{"message":"Failed to authenticate.","status":400}`。

**每张表的固定端点**（把 `<表>` 换成你的表名）：
```
GET    /api/collections/<表>/records            列表 (?filter= ?sort= ?page= ?perPage= ?expand=)
GET    /api/collections/<表>/records/<id>        单条
POST   /api/collections/<表>/records            新建
PATCH  /api/collections/<表>/records/<id>        更新
DELETE /api/collections/<表>/records/<id>        删除
POST   /api/collections/<表>/auth-with-password  登录（仅 auth 表）
POST   /api/collections/<表>/auth-refresh        刷新 token（仅 auth 表）
GET    /api/files/<表>/<记录id>/<文件名>          下载上传的文件
GET    /api/realtime                            实时订阅（SSE）
GET    /api/health                              健康检查（无需鉴权）
```

**查看 / 导出表结构**：
- 浏览器看：打开 `<地址>/_/` 用超管登录 → admin 后台左侧是所有表，点进去看字段、记录、访问规则，每张表还有 "API Preview" 示例。`/api/collections` 直接在浏览器打是 401（要超管 token），所以看结构走 `/_/` 后台。
- 程序取：超管登录后 `GET /api/collections` 返回所有表的完整结构（字段/类型/规则），这是最接近"机器可读 spec"的东西。

开发期用超管调 API 的例子：
```bash
B=http://127.0.0.1:8090
TOKEN=$(curl -s -X POST "$B/api/collections/_superusers/auth-with-password" \
  -H 'Content-Type: application/json' \
  -d '{"identity":"<管理员邮箱>","password":"<密码>"}' | jq -r .token)
curl -s "$B/api/collections" -H "Authorization: Bearer $TOKEN" | jq '.items[].name'
```

**前端调用一律用 SDK，别手拼 fetch**：
```js
import PocketBase from "pocketbase"
const pb = new PocketBase(location.origin)              // 和前端同源
await pb.collection("users").authWithPassword(email, password)  // 登录，自动存 token
const items = await pb.collection("expenses").getFullList()     // 之后请求自动带 token
pb.authStore.isValid   // 是否已登录
pb.authStore.clear()   // 退出登录
```

## 权限：默认收紧，别让谁都能读写

PocketBase 每张表有 list/view/create/update/delete 五条访问规则，规则值的含义（都经实测）：

- **不填（null）= 锁定**：只有超级管理员能访问，最安全的默认。
- **空字符串 `""` = 公开**：任何人都能访问——业务表几乎都不该这样。
- **写表达式 = 按条件**：例如按 owner 限定。

给"每个人只能看自己数据"的表，配 owner 归属规则：

- 记录带一个 `owner` 字段（关联账号表）。
- 读（list/view）：`@request.auth.id != "" && owner = @request.auth.id`
- 建（create）：`@request.auth.id != "" && @request.body.owner = @request.auth.id`（防止把 owner 填成别人）
- 改（update）：`owner = @request.auth.id && @request.body.owner = @request.auth.id`（防止改走 owner）
- 删（delete）：`owner = @request.auth.id`

账号表（auth 类型）：

- **跨用户读取铁律（最容易踩的洞）**：所有业务表的 list/view 都不能只写 `@request.auth.id != ""`，必须按本人 owner、组织或明确角色限定；账号表如果带 `api_key`/`balance`/`token`/密钥/余额等敏感字段尤其如此。宽读规则会让任何登录用户列出所有人的记录。account 表默认写 `id = @request.auth.id`（只看自己），要"管理员能看全部"就写 `id = @request.auth.id || @request.auth.is_admin = true`。
- 账号表有 `is_admin`、角色或权限字段且开放 update 时，规则必须追加
  `@request.body.<权限字段>:changed = false`，禁止普通成员把自己提升为管理员。
- **全新实例不会自动创建 `users`**：v0.39.7 初始只有 `_superusers`；应用需要登录时自行创建 auth 类型账号表（可命名为 `users` 或业务名称），并在创建时收紧规则。
- **默认不要开放公开注册**（`createRule` 别设成 `""`）。首期用管理员建号：账号表 `createRule` 限定为管理员（如某个标记字段为真），成员由管理员建。
- 改他人密码等特权操作用账号表的 `manageRule`——注意 `manageRule` **不**给建号权，建号看 `createRule`。
- 确需公开提交表单（匿名报名/意见）：只把该表的 `createRule` 设为 `""` 放行匿名提交，list/view 仍锁定，别让人读到别人提交的内容。默认架构没有反代层帮你限流（见上面「发布」第 5 步单容器约定），但不用自己造轮子——PocketBase v0.23+（沙盒内置版本更新）自带限流器，超管登录后 `PATCH /api/settings` 传 `rateLimits`（形如 `{"enabled": true, "rules": [{"label": "...", "audience": "", "duration": <秒>, "maxRequests": <次数>}]}`）即可开启；`label` 支持 tag/完整路径/路径前缀，`*:create` 覆盖全部创建请求，写成具体路径能精确到这一张表（比如 `/api/collections/<表>/records:create`），实际生效的规则和可用的 label 写法在 `/_/` 后台 Settings > Application 里能看到、也能对着界面核对。执行 `blade db audit --public <表名>`——**这条命令是开发者对"这张表确实要公开、已经配好限流"的声明式确认，它不会替你验证限流是否真的生效**，别把它当成自动化检测。

**服务端组件（如自建 API 网关）访问 PocketBase 别用 superuser**：superuser 绕过所有规则，服务端拿到=全库大门敞开。应给它一个受限的服务账号 + 精确 rule，只授它真正需要的读写。

发布前先运行 `blade db audit`，再运行你按本应用生成的权限矩阵。静态门禁负责确定性平台
不变量；owner、组织、角色和管理员能力是否符合业务意图，由真实身份与真实请求的矩阵结果
确认。任一项未通过都先收紧，不要靠肉眼猜 rule 表达式。

## 给最终用户的界面用业务语言

界面和文案面向财务/法务/市场等非技术用户：说"账号、数据表、成员、权限、初始数据、应用管理员"，不要暴露 collection、rule、superuser、migration 这些技术词。

## 别做的事

- **别在前端硬编码后端地址**（尤其宿主机/局域网 IP 如 `http://192.168.x.x:8090`）——一律 `new PocketBase(location.origin)`，开发期用 Vite 代理打到本地 8090。写死地址发布后必然连错后端。
- 别把 `pb_data` 提交进代码或打进发布包（含运行数据、上传文件、账号、admin 凭据）。
- 别把超级管理员账号或密码写进前端、发给最终用户、或留在代码里。
- 前端别引外部 CDN（离线环境），也别按包名在线安装 PocketBase SDK。只能把镜像内
  固定并校验过的 `pocketbase-0.27.0.tgz` 复制到项目 `vendor/` 后，以相对路径安装。
