# 组织智能体

ORGA 独立发布，tag 使用 `orga-YYMM.M.N[-beta.N/-rc.N]`，首个版本为 `orga-2612.0.0-beta.1`；镜像由 `.github/workflows/orga-image-release.yml` 构建。步骤见 [RELEASE.md](RELEASE.md)。

运行工作台支持流程看板、任务列表、Issue、文字表格 1/2 号、图标聚集、3D 流程战场、极简清单八种 Mod，以及 Mod 专属配色主题。字段、接口、Mod 和主题的扩展契约见 [`docs/runtime-ui-contract.md`](docs/runtime-ui-contract.md)。

原型见 [`261027-Blade 组织智能体.html`](261027-Blade%20组织智能体.html)，需求与取舍见 [`REQUIREMENTS.md`](REQUIREMENTS.md)，**已实现功能的详细说明见 [`docs/functional-overview.md`](docs/functional-overview.md)**。

**当前状态：可点击骨架 + 真实 BA 登录 + 真实对话搭建 + 蓝图持久化 + 同组织发布。** 搭建会话走 BA 智能体，通过 MCP 工具直接改数据库里的蓝图；管理员发布时可选同组织成员，成员登录后从「我的工作台」进入。工作台的业务数据仍是演示数据，模版沙箱、真实事项尚未接入。

## 运行

先确认 BA 可用。本地默认是 `http://agent.ba.test` / `http://oauth.ba.test`；连 preview 用 `pnpm dev:preview`。

```bash
cd apps/orgnizational-agent
pnpm install
pnpm dev          # 页面 5174，API 3102；默认连本地 agent.ba.test
pnpm dev:preview  # 页面 5174，API 3102；连 https://agent.preview.bladeai.com.cn，数据同样放 <app>/data
pnpm start:preview # 只跑 3102，构建后直接提供页面；同样连 preview BA
./start.sh         # 默认 preview，3102；./start.sh local 切本地 BA
# 可复制 .env.example 为 .env.local 配置 BA、端口和数据目录
pnpm run dev:stop # 端口被上一次 dev 占用时，先清掉 3102/5174
pnpm run dev:restart # 等价于 dev:stop + dev
```

生产预览（不带 Vite，用 API 直接托管构建产物）：

```bash
pnpm start       # 构建 + 启动 + 监听 server/shared/web，保存后自动重启；打开 http://127.0.0.1:3102
pnpm start:once  # 只构建并启动一次
pnpm start:prod  # 直接用已有 dist 启动（部署）
```

`pnpm start` 默认把 `OA_PUBLIC_URL` 设为 `http://127.0.0.1:3102`，本地登录不会跳回 5174；部署时仍应显式设成实际访问地址。日常改代码用 `pnpm dev` 更快（Vite HMR），`pnpm start` 用于接近生产的预览。

### 对话报 `Application tool connection failed`

先确认 BA 网关活着：

```bash
curl -i http://agent.ba.test/api/version
```

- `502 Bad Gateway` / 连不上：BA 没起或网关挂了，先跑仓库根目录的 `./start_server.sh`；
- `401/403`：登录过期，退出重新登录；
- BA 正常但偶发失败：应用会自动重连重试几次，仍失败再重进对话。

> `pnpm dev` 启动前会检查 3102/5174。如果报“端口已被占用”，说明上一次 dev 的 Node 子进程没退干净；先 `pnpm run dev:stop`，不要同时开两个 dev。
>
> 有时会看到 `vite exited with code 143`：这不是热更新坏了。API 绑不上 3102 时会退出，`concurrently -k` 随即给 Vite 发 SIGTERM（143）。Vite 之前还会悄悄换到 5175，导致 OAuth 来源和代理全错；现在 `strictPort` 会直接报错。

生产构建：`pnpm build`（前端 + 单文件服务，SDK 打进服务端产物），`pnpm start`。生产部署时 `OA_PUBLIC_URL` 必须设成实际访问地址，否则 OAuth 的 `client_origin` 校验不会通过。

数据库固定在 `apps/orgnizational-agent/data`，启动日志会打印 `[store] 数据目录 …` 和成员/有效登录数；从仓库根目录还是 app 目录启动都读写同一份。旧版本如果曾在别的 cwd 下建过库，把那个 `data` 目录整体拷到 app 下即可。

登录会话存在 `data/org.sqlite` 的 `logins` 表，cookie 有效期 30 天，**重启服务不会掉登录**。不要删除 `data/`；开发脚本和 `pnpm run dev:stop` 都不会动它。若在 `localhost` 和 `127.0.0.1` 之间切换，浏览器会当成两个站点，需要各登录一次——固定用一个地址访问。

工作台每次创建/保存/发布/增删成员后，会把数据库和 `key` 备份到 `apps/orgnizational-agent/.data-backups/`（保留最近 8 份，不进 git）。如果整个 `data/` 被误删，下次启动会自动从最新备份恢复；如果 `data/` 还在但内容为空，自动恢复不会覆盖它，需要手动选择备份目录恢复。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `OA_PORT` | `3102` | API 监听端口 |
| `OA_HOST` | `127.0.0.1` | API 监听地址 |
| `OA_BA_URL` | `http://agent.ba.test` | BA 网关：token 交换、getMe、后续会话 |
| `OA_PUBLIC_URL` | `http://127.0.0.1:5174` | 浏览器访问地址，OAuth 的 `client_origin` 必须与它一致 |
| `OA_DATA_DIR` | `<app>/data` | SQLite 与加密 key，**不进 git**；相对路径按项目根目录解析，不受启动 cwd 影响 |
| `OA_PA_URL` | 空（`./start.sh` 的 preview 模式默认 preview PA） | 用户自己的个人助手地址；工作台勾选后把接入写进去 |
| `OA_ALLOWED_ORIGINS` | 空 | 额外的登录来源，逗号分隔；默认允许 `OA_PUBLIC_URL`，开发时自动兼容 `localhost` / `127.0.0.1` 同端口 |

## 用户与发布

- 团队页（工坊「我的团队」）走 blade-oauth 的团队接口。OA 登录拿到的是 BA 封装的凭据，OAuth 不认，所以首次打开时经 BA `GET/POST /api/user/api-keys/` 取一把 `sk-blade-v3-` PAT，加密存进 `members.oauth_token` 复用；OAuth 拒绝时自动换一把再试。这把凭据和 BA 登录凭据同等级，只留服务端，不下发浏览器。
- 组织人员来自 BA `GET /api/agent-board/assignable-users`（内部是 `OrgClient.my_members`），只返回同组织的人；服务端缓存到 `org_people`，5 分钟过期，可手动刷新。
- 管理员/创建者在工坊里按当前工作台编辑技能、规则、连接器、知识库和成员；技能来自 BA 全量技能库，系统连接来自 BA `/api/connectors`，知识库来自 BA `/api/registry/kb`。
- 新建工作台时**创建人默认加入并成为负责人，且不能移出自己**；发布弹窗默认勾选创建人，其他同组织成员按需选择。确认后写入 `workbench_members`，普通成员登录后先看到「我的工作台」列表，进入具体工作台才是 Desk。
- 所有登录成员都可以创建工作台。工作台负责人可以设置三档可见性：`仅自己`、`团队可见`（工作台成员）、`组织可见`（所有登录成员）。新建默认「仅自己可见」；负责人可以在工坊的工作台编辑页切换。

## 对外接口

- 发起工作：`POST {OA_PUBLIC_URL}/api/workbench/<id>/start/<token>`，JSON 作为输入；可传 `assigneeId` 指定负责人，不传则从此工作台成员中随机分配。成员 ID 列表可通过同 token 的 `GET /api/workbench/<id>/members/<token>` 获取；token 在「系统连接 → 对外接口」里生成/刷新，旧 URL 立即失效。
- 外部确认 Webhook：`POST {OA_PUBLIC_URL}/api/workbench/<id>/confirm/<token>`；token 在事项抽屉生成，页面链接是 `/external/confirm/<token>`。
- 创建工作台时自动生成一套接口 token；Webhook URL/token 只在登录后的系统连接界面展示和刷新，不暴露给 AI。
- 在工作台页面勾选「由我的 PA 管理」后，OA 用成员的 BA 凭据调用 `OA_PA_URL` 的 `POST /api/workbench-links`。PA 核验身份、保存工作台的发起地址和事项地址，再返回 `workbenchId`。取消勾选时，OA 按工作台 ID 调用 `DELETE /api/workbench-links/<workbenchId>` 解除该成员的接入。刷新发起 Token 会同步已接入助手的地址。同步失败的成员会在开关旁看到原因，可以重新勾选恢复接入。

## 删除工作台

工作台列表每行有「删除」。工作台删除前会备份数据库，删除时移除成员关系、搭建会话、外部确认记录和接口 Token。删除也会解除成员的 PA 接入。PA 暂时无法解除接入时，OA 会保留失败原因，交由现有巡检重试。目录只在首次建库时种一次，删掉后重启不会复活。

## 工坊地址

- 工作台列表：`#/studio`
- 进入具体工作台：`#/studio/<workbenchId>`，刷新后仍停留在该工作台
- 返回「所有工作台」恢复 `#/studio`

## 蓝图数据结构

对话产出的不是页面，而是一份可执行的结构；工作台的阶段、卡片接力、抽屉里的决策链全部从它派生。完整定义见 [BLUEPRINT.md](BLUEPRINT.md)，实现见 [`shared/blueprint.ts`](shared/blueprint.ts)。

```ts
Blueprint {
  capability: { itemTypes, rules, skills, connectors, pages }   // 图 1
  flow: {
    stages: Stage[]        // 我方步骤（看板列）+ 每步助手做什么、谁拍板
    chains: DecisionChain[] // 对方步骤（决策链）+ 卡在哪个角色
  }
}
```

接力棒只有一个入口 `deriveBaton(item, blueprint)`：助手能办完 → 助手在办；命中规则 → 轮到你；对方节点没到位 → 轮到对方；等回复 → 等对方。工作台的三个计数、卡片徽标、抽屉按钮都用它，不各写一份判断。

跑一遍结构测试：

```bash
pnpm test    # shared/blueprint.ts 的派生与校验
```

## 登录与权限

- 点「用 Blade 账号登录」→（用 `localhost:5174` 或 `127.0.0.1:5174` 打开都可以，后端按请求的实际来源签发授权）→ 弹窗打开 BA 授权页 → BA 跳 `oauth.ba.test` 登录 → 回到 BA 的授权确认页 → 点「允许并连接」→ 本服务换 PAT、取 `getMe()`、写会话 cookie。
- **管理员以 BA 的 `is_admin` 为准**：`wangcongwu` 是管理员，能看到「工坊」；`robot001` 是普通用户，只看到工作台，直接访问 `#/studio` 会被退回。
- PAT 只存服务端（AES-256-GCM + `data/key`），浏览器只有 HttpOnly 的 `oa_session`。
- 前端隐藏工坊只是展示层；接入蓝图写接口时必须在服务端再判一次 `is_admin`。

## 现在可以点什么

**工作台（`#/desk`）**

- 线索看板 → 点卡片打开抽屉：回复草稿、客户决策链、判断依据（附来源）、接力记录。
- 「确认并发送」→ 事项从「轮到你」转到「助手在办」，计数和卡片一起更新。
- 底部对话输入「以后公司发新品、行业有新规，都这样帮我过一遍。」→ 助手给做法 →「建这个看板」生成「机会雷达」。
- 左侧切换页面：看板、客户健康表、本周日程、我的业绩、报价单、机会雷达。
- 「轮到我」：助手发现的机会 + 待授权。
- 底部「交给助手」输入框：可查询工作台事项、更新优先级/截止/标签、切换视图，并确认分配给自己的本人确认点；外部确认点不会开放给对话工具。

**工坊（`#/studio`，仅管理员）**

- 默认是「工作台」列表：从 SQLite 读取已有工作台，显示岗位、版本、使用人数、状态和最近更新。首次启动会种 12 个岗位：华东销售、财务对账、客服一线、生产计划、法务合同、招聘专员、市场活动、采购寻源、研发需求、故障值班、发布管理、IT 服务台。
- 「对话搭建新的」→ 立即新建一份空白工作台草稿 → 打开真实 BA 会话，用一段话描述岗位（例如“特色盒子发布流程”）→ 智能体通过 MCP 工具写事项、规则、阶段、决策链、页面和下发的人 → 右侧实时预览 → 确认后发布。
- 「进入修改」→ 打开该工作台的真实搭建会话，继续用对话改结构；改完在右侧点「发布」生成新版本。
- 生成后再发一句「每条线索标出客户的决策链」，预览里出现决策链。
- 岗位蓝图（组织总量）/ 回流建议 / 技能库 / 系统连接 / 审计与留痕可切换；技能库从 BA 实时读取。
- 蓝图的列表、版本与发布已落 SQLite；搭建会话、消息也存在本系统；服务端对列表/读取/发布/搭建接口都做了 `is_admin` 校验。

## 目录

```
docs/
  functional-overview.md  已实现功能、接口、限制与变更记录
server/
  index.ts      Fastify：静态资源、tRPC、健康检查
  auth.ts       BA OAuth：start / complete / me / logout
  store.ts      SQLite：成员、会话、加密 PAT
  router.ts     tRPC：me / member / health
  config.ts     端口、BA 地址、数据目录
web/
  App.tsx       登录门禁、外壳、管理员门禁
  Login.tsx     登录页
  Desk.tsx      工作台
  Boards.tsx    页面渲染器
  Studio.tsx    工坊
  Drawer.tsx    事项抽屉
  mock.ts       演示数据
  styles.css    原型视觉
```

## 下一步

1. 草稿与已发布版本分离，支持 diff、回滚与灰度。
2. 按蓝图实例化每人的工作台与事项，替换 `web/mock.ts`。
3. 页面改用 blade-one 的模版机制：多文件 TSX 存库、服务端 esbuild、`srcdoc` 沙箱、`__oa.call(key)` 取数。
4. 真实连接器（邮箱/企微/CRM/工单/监控）与凭据管理。
5. 成员/岗位管理、审计落库、移动审批。
