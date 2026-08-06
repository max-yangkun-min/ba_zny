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
- **后端扩展（pb_hooks，不用改 Go 不用重编译）**：在 `pb_hooks/*.js` 里写自定义接口（`routerAdd`）、事件钩子（`onRecordCreate` 等做服务端校验/联动）、定时任务（`cronAdd`）。
- **静态托管前端**：前端构建产物放 `pb_public/`，PocketBase 可以托管这些文件；生产环境仍必须由唯一对外的反向代理转发安全路由，PocketBase 只监听 loopback。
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
└── blade-app.yaml   发布清单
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

3. **接前端（离线）**：沙盒已烘焙并校验 `pocketbase@0.27.0` 的本地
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
   **为什么同源能成立**：发布时由唯一对外的反向代理提供同源入口；开发期前端在 Vite dev server、PocketBase 在 `blade pocketbase` 分配的**动态端口** → 给 Vite 配代理，**target 从 `.pb/instance.json` 读端口，别写死**：
   ```ts
   // vite.config.ts
   import { defineConfig } from "vite"
   import { existsSync, readFileSync } from "node:fs"
   const pbPort = existsSync(".pb/instance.json")
     ? JSON.parse(readFileSync(".pb/instance.json", "utf8")).port : 8090
   export default defineConfig({
     server: {
       proxy: {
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

5. **发布**：**先把前端构建进 `pb_public`**（`vite build --outDir pb_public`）。当前 `blade deploy` 会把 `blade-app.yaml` 的 `port` 直接映射为应用公开端口，因此**禁止**把这个端口直接设为 PocketBase，也禁止使用 `pocketbase serve --http=0.0.0.0:<port>` 作为发布启动命令；这样会把 `/_/` 管理入口一并暴露。

   PocketBase 应只监听 `127.0.0.1:<内部端口>`，由反向代理作为唯一公开进程。代理必须默认拒绝，再按应用声明的 collection + HTTP method 精确放行业务 records、登录/刷新、realtime、files 和静态资源；禁止整段转发 `/api`。代理必须显式拒绝 `/_/`、`_superusers`、`/api/collections` 管理接口、`/api/backups`、`/api/settings`、`/api/crons` 和 `/api/logs`，未识别的新接口也默认拒绝。在平台提供反向代理 + 多进程 supervisor 的正式发布模板前，不要对 PocketBase 应用执行 `blade deploy`。

   后续使用正式发布模板生成 `blade-app.yaml` 时，必须同时声明数据卷和制品排除：
   ```yaml
   volumes:
     - pb_data
   exclude:
     - pb_data
     - pb_data/**
     - .pb
     - .pb/**
   ```
   `volumes` 只负责运行时持久化，不会自动把目录移出发布快照；所以上述 `exclude` 不能省略。发布包只带 `pb_public` + `pb_migrations`，**绝不带 `pb_data` 或 `.pb`**（里面有运行数据、账号和本地超管凭据）。
   > **发布前必查:前端别把 `pb_public` 留空。** 开发期前端跑在 Vite dev server,发布必须 `vite build` 到 `pb_public`,否则线上没有前端。

   ### ⚠️ Docker 部署两条硬约定（务必遵守）

   **① 数据持久化：只挂一个外层目录，实例各占一个子目录。**
   PocketBase 唯一需要持久化的就是 `pb_data`（记录/上传文件/账号）。**把 `pb_data` 放在一个统一的外层持久目录下，每个实例一个子目录**（容器内如 `/data/<应用名>/pb_data`），部署时**只把这一个外层目录挂成卷**（`-v pbstore:/data`）就覆盖所有实例的数据——不用给每个实例单独挂卷、也绝不会漏。将来加新实例=在 `/data` 下建个子目录即可。
   - `pb_data`（含 `pb_data/backups`）**绝不进镜像/制品**——它是运行数据不是代码。
   - `start` 里对应指到该目录，例如 `pocketbase serve --dir=/data/<应用名>/pb_data ...`。

   **② PocketBase 端口只在容器内（loopback），不直接对外；反向代理按业务路由 allowlist 转发。**
   不要把 PocketBase 端口直接映射出去、也不要让前端直连 PocketBase 端口。对外统一走**前端服务 / 反向代理**，PocketBase 使用 `pocketbase serve --http=127.0.0.1:<内部端口>`。代理默认拒绝，仅按清单里声明的 collection 和 HTTP method 放行业务 records、指定 auth collection 的登录/刷新、realtime、files 与静态资源；不要用笼统的 `/api → PocketBase` 规则。
   - **显式拒绝管理面**：`/_/`、`_superusers`、collection 管理、backups、settings、crons、logs 一律不对外；规则未识别的新 PocketBase API 也拒绝。
   - 具体反代配置见下面「多服务应用发布注意点」——单服务应用也照做（反代/静态服务在前，PocketBase 只 loopback）。

   **多服务应用发布注意点（除了 PocketBase 还有自建后端，如 API 网关/Python 服务）**：

   - **生产必须加反向代理，否则非 PocketBase 路径会 404**（最常踩）：开发期靠 Vite 代理分发请求；生产要在最前面放一个反代（Caddy/nginx），**唯一对外端口**按精确 allowlist 转发 PocketBase 业务路由，并把 `/gateway/*` 转到自建服务。不要把整个 `/api` 转给 PocketBase；`/_/` 和全部管理 API 默认拒绝。它替代 Vite 的开发代理。
   - **多进程要正经编排**：反代 + PocketBase + 自建服务别 `a & b & c` 裸拼；用入口脚本 + `tini`/`dumb-init` 当 PID1（转发 SIGTERM），任一关键进程死则容器退出；自建服务和 PocketBase 只监听容器内 loopback，只有反代对外。
   - **数据只在卷、密钥只在运行时**：`pb_data`（含 `pb_data/backups`）挂持久卷、绝不进制品/镜像；自建服务的 admin token、上游 API key 走 env/secret 注入，别烘焙进镜像；superuser 别烘焙。
   - **对外地址一律同源**：给最终用户看的任何地址（API base_url、下载链接等）也用同源相对路径或 `location.origin`，绝不写死宿主机 IP，写死了发布后客户直接连不上；同一应用里所有地址要一致，别一半同源、一半写死。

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
- 确需公开提交表单（匿名报名/意见）：只把该表的 `createRule` 设为 `""` 放行匿名提交，list/view 仍锁定，别让人读到别人提交的内容；代理层必须配置限流，执行 `blade db audit --public <表名>` 即明确确认该表限流已经生效。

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
