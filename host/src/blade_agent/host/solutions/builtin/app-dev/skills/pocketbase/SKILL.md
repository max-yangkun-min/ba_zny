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

需要 `ui`、`ports` 或 `history` 等平台目录内的能力时，先用 `lazy_tool_search` 查看所需平台能力（例如 `platform:ui/show`），再用 `lazy_tool_run` 按 schema 调用。应用上线、PocketBase 等未迁移能力仍按本 Skill 使用 CLI。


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
- **后端扩展**：在 `pb_hooks/*.pb.js` 中定义自定义路由、事件钩子和定时任务。文件改动会触发热重载，路由不生效先检查后缀和 `.pb/pocketbase.log`。
- **静态托管**：构建产物放到 `pb_public/`，由 PocketBase 同源提供。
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
   已经按下面这套 PocketBase 单容器规范预置好了（含超管账号随机密码认领，见 [发布细节](references/deployment.md)），
   只需要把 `Dockerfile` 里的 `__SANDBOX_IMAGE__` 换成 `blade app deploy sandbox-image` 的
   返回值；其余按 deploy skill「触发部署」一节走 `blade app deploy up`：`--container-port`
   传容器内监听端口、`--host-port` 传 `blade app deploy pick-port` 的返回值、`--persist-path
   /app/pb_data` 挂持久卷（跟骨架 compose 原来声明的卷名一致，不会因为切换流程丢失已有数据），
   **不要传 `--command`**（见 [发布细节](references/deployment.md)，让 `entrypoint.sh` 自己接管启动逻辑）。目录里
   没有这几个文件（从零起步、或用户指定了其他技术栈）时，才按 `deploy` skill 的标准流程从头
   生成——具体步骤见 deploy skill，这里只写 PocketBase 特有的部分。

   PocketBase 用同一个端口托管 `pb_public`、业务 API 和管理端。上线前构建前端，使用 `entrypoint.sh` 随机初始化超管密码，再启动服务。自建后端需要留在同一个容器时，由 `pb_hooks` 的路由转发。启动参数、持久卷与敏感业务的管理端要求见 [发布细节](references/deployment.md)。

## API 与鉴权

前端使用 PocketBase SDK，以 `location.origin` 为服务地址。应用用户在业务 auth 表中登录，超管账号仅用于开发和运维。调试端点或检查表结构时，读取 [REST 与鉴权](references/api.md)。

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
- 确需公开提交表单（匿名报名/意见）：只把该表的 `createRule` 设为 `""` 放行匿名提交，list/view 仍锁定，别让人读到别人提交的内容。默认架构没有反代层帮你限流（见 [发布细节](references/deployment.md)），但不用自己造轮子——PocketBase v0.23+（沙盒内置版本更新）自带限流器，超管登录后 `PATCH /api/settings` 传 `rateLimits`（形如 `{"enabled": true, "rules": [{"label": "...", "audience": "", "duration": <秒>, "maxRequests": <次数>}]}`）即可开启；`label` 支持 tag/完整路径/路径前缀，`*:create` 覆盖全部创建请求，写成具体路径能精确到这一张表（比如 `/api/collections/<表>/records:create`），实际生效的规则和可用的 label 写法在 `/_/` 后台 Settings > Application 里能看到、也能对着界面核对。执行 `blade db audit --public <表名>`——**这条命令是开发者对"这张表确实要公开、已经配好限流"的声明式确认，它不会替你验证限流是否真的生效**，别把它当成自动化检测。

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
