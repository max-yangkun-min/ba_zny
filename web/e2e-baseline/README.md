# e2e-baseline：请求基线、截图基线与会话录制

前端重构（#3057）的验证网之一（#3058）。在「生产构建前端 + 真实后端」上做三件事：

1. **请求基线**：四个场景记录全部 HTTP 请求和 socket.io 帧，按「方法 + 路径模板」分组，输出 JSON 和 Markdown 汇总；对比脚本给出两次运行的差异表。
2. **截图基线**：关键页面在浅色、深色、390px 宽下的参考截图，用 Playwright 自带的 `toHaveScreenshot` 比对。
3. **会话录制**：S4 场景顺带把真实会话录成聊天一致性夹具的录制样本（`blade-chat-consistency/v1`）。

**不进 CI**：请求基线和截图（`<blade-chat>` 示例页除外）依赖真实后端、真实账号、真实模型调用，CI 里没有这些；而且请求数、响应字节本身会随后端版本和数据变化，不适合做硬门禁。每个重构子项的 PR 在自己分支上手动跑一次，把对比表贴进 PR 描述。

## 准备

```bash
# 1. 生产构建（改完前端代码后都要重新构建，preview 只服务 dist）
pnpm --filter @agent/web build

# 2. 用 vite preview 起生产构建，/api、/config.json、/socket.io 代理到真实后端
#    （preview 沿用 vite.config.ts 里 server.proxy 的配置，端口默认 4173）
cd web/apps/web && VITE_BACKEND_URL=http://box:8020 npx vite preview --port 4173 --strictPort

# 3. 本目录下写 .env（已 gitignore，账号密码只放这里）
```

`.env` 示例：

```bash
BASELINE_BASE_URL=http://localhost:4173     # 被测前端
BASELINE_LOGIN_URL=http://box:8020          # 能走完 OAuth 登录的地址
BASELINE_USERNAME=...
BASELINE_PASSWORD=...
BASELINE_SESSION_A=2026-0923-0817-g1dqby15  # S2/S3 用的两个空闲会话
BASELINE_SESSION_B=2026-0923-0802-fs54shmc
BASELINE_RICH_SESSION=2026-0923-1734-f2ki3o4f  # 截图必填：含工具卡、计划面板、未作答提问卡的会话
BASELINE_FACTORY_PROJECT=5     # 软件工厂截图与 S5/S6 用的合成项目（属于合成账号），只能放合成数据
BASELINE_SAMPLE_ACCOUNT=...     # 录会话样本（S4）用的合成账号，只能是专门建的普通权限账号，见「会话录制」
BASELINE_SAMPLE_PASSWORD=...
```

### 登录怎么做的

内置 Web 用 HttpOnly cookie（`blade_token` / `blade_refresh_token`）鉴权。blade-oauth 只接受已注册的回调地址（box 上是 `http://box:8020/...`），本地 preview 的 `localhost:4173` 没法直接走 OAuth。所以 `tests/auth.setup.ts` 在 `BASELINE_LOGIN_URL` 上用账号密码走一遍真实登录，把拿到的 cookie 改挂到 `BASELINE_BASE_URL` 的域名下存成 `.auth/state.json`（已 gitignore）；preview 把 `/api` 原样代理到同一个后端，cookie 就能用。cookie 不区分端口，只需要改域名。

也可以用 `BASELINE_STORAGE_STATE=<文件>` 直接提供一份 Playwright storageState，跳过登录。

## 运行

在 `web/e2e-baseline` 下：

```bash
pnpm requests            # 四个场景的请求基线（S4 会真实调用一次模型，并写出录制样本）
pnpm requests -g "S1|S2|S3"   # 只跑不花模型调用的三个场景（软件工厂场景用 -g "S5|S6"）（参数直接跟在后面，不要加 --，否则过滤不生效会连 S4 一起跑）
pnpm record              # 只跑 S4（请求记录 + 会话录制）
pnpm screenshots         # 和已提交的截图基线比对
pnpm screenshots:update  # 重新生成截图基线（只在确认过的视觉变化时用）
# 只补拍新增页面、不动已有基线：npx playwright test --project=screenshots -g "<用例名>" --update-snapshots=missing
node scripts/seed-live-pages.mjs   # 在合成账号下准备实时数据页面的合成数据（可重复执行）
pnpm compare <前.json> <后.json> [--all] [--out diff.md]
pnpm summarize <requests.json> [--out requests.md]
pnpm redact-sample <sample.json> --host box   # 脱敏规则更新后，对已提交的录制样本重新脱敏（不用重录）
pnpm test:unit           # 对比与脱敏规则的单元测试（node --test，不需要后端）
```

提交到 spec 的基线是这样生成的：

```bash
BASELINE_LABEL=baseline BASELINE_OUT_DIR=../../docs/specs/260924-frontend-refactor/baseline pnpm requests
pnpm screenshots:update
```

子项 PR 的对比流程：

```bash
BASELINE_LABEL=my-branch pnpm requests        # 输出到 output/requests-my-branch.{json,md}
pnpm compare ../../docs/specs/260924-frontend-refactor/baseline/requests-baseline.json output/requests-my-branch.json
pnpm screenshots                              # 失败时 test-results/ 下有 actual / diff 图
```

同一版本多跑几次，请求数本身会抖动，是时序决定的，不是回归：S1、S3 一般在 ±1~2 以内（例如某个列表接口因竞态多拉一次）；S2 抖得更大，同一版本连跑 4 次是 148、152、156、148，多出来的是 `GET /api/sessions/:id/turns` 与 `GET /api/sessions/:id`，跟着订阅应答的次数走。看到这个范围内的变化先复跑两三次再下结论。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `BASELINE_BASE_URL` | `http://localhost:4173` | 被测前端地址 |
| `BASELINE_LOGIN_URL` | 同 `BASELINE_BASE_URL` | 走 OAuth 登录的地址，cookie 从这里搬到被测前端 |
| `BASELINE_USERNAME` / `BASELINE_PASSWORD` | 无 | 登录账号 |
| `BASELINE_STORAGE_STATE` | 无 | 已有登录态文件，设置后跳过登录 |
| `BASELINE_LABEL` | 当前 commit | 输出文件名 `requests-<label>.json` 与样本元数据里的标签 |
| `BASELINE_OUT_DIR` | `output/` | 请求基线输出目录 |
| `BASELINE_SESSION_A` / `BASELINE_SESSION_B` | 自动挑两个标题唯一的空闲会话 | S2 打开 A，S3 在 A、B 间切换。S4 每次都会新建会话，自动挑选会漂移，要可比就固定下来 |
| `BASELINE_RICH_SESSION` | 无，**截图必填** | 聊天页截图用的会话，需含工具卡、计划面板、提问卡。比对和生成基线都要求提供，缺了聊天页三条用例直接报环境错误，不会跳过 |
| `BASELINE_FACTORY_PROJECT` | 无（不回退到账号里的项目） | 软件工厂截图与 S6 用的项目。**只能是合成账号下专门准备、只放合成数据的项目**：工厂页会把项目对话和文件树原样画出来，无法遮罩。工厂截图与 S5/S6 都用合成账号登录。已有 `factory-*.png` 基线时缺配置直接失败；还没有基线时以「工厂截图未纳入基线」注解跳过 |
| `BASELINE_FACTORY_DWELL_MS` | `45000` | S6 在工厂项目页停留多久（从导航起算），用来看清按时间触发的轮询 |
| `BASELINE_S4_PROMPT` | 见 `lib/env.ts` | S4 发送的消息 |
| `BASELINE_S4_WINDOW_MS` | `60000` | S4 发送后记录多久 |
| `BASELINE_IDLE_MS` / `BASELINE_IDLE_MAX_MS` | `5000` / `60000` | 「空闲」= 所有普通请求都结束后再安静这么久；等待上限（到了仍有在途请求会写进报告） |
| `BASELINE_S4_SETTLE_MAX_MS` | `180000` | 录样本时等会话结束的上限 |
| `BASELINE_SAMPLE_NAME` | `s4-plan-tool-ask` | 录制样本名（即文件名） |
| `BASELINE_SAMPLE_ACCOUNT` / `BASELINE_SAMPLE_PASSWORD` | 无 | 录会话样本用的合成账号。配置后整个 S4（请求统计和样本）用它登录；没配置时 S4 用主账号记请求统计，写样本前的账号守卫让用例失败 |
| `BASELINE_SCREENSHOT_DIR` | `docs/specs/260924-frontend-refactor/baseline/screenshots` | 截图参考图目录 |
| `BASELINE_RECORD_DIR` | `web/packages/agent-client/tests/fixtures/chat-consistency/recorded` | 录制样本输出目录 |

## 场景定义

每个场景用全新的浏览器上下文：只带登录 cookie，没有 localStorage，没有 HTTP 缓存。

| 场景 | 做法 | 记录范围 |
| --- | --- | --- |
| S1 冷启动 | 打开 `/chat` | 从导航开始，到所有普通请求结束后再安静 `BASELINE_IDLE_MS` |
| S2 打开空闲会话 | 深链打开 `/chat/:A` | 同上 |
| S3 会话切换 | 先打开 A 并等静默（不计入），再在侧栏点击 B、A 来回 3 轮（6 次切换），每次等静默 | 第一次点击起到最后一次静默 |
| S4 会话运行中 | 打开 `/chat` 并等静默（不计入），在首页输入框发送一条会调用工具的消息 | 发送后 `BASELINE_S4_WINDOW_MS`，含新建会话本身的请求 |
| S5 软件工厂项目列表 | 合成账号打开 `/projects` | 从导航开始，到所有普通请求结束后再安静 `BASELINE_IDLE_MS` |
| S6 软件工厂项目对话 | 合成账号深链打开 `/p/:id/chat`（`BASELINE_FACTORY_PROJECT`） | 从导航起固定 `BASELINE_FACTORY_DWELL_MS`（默认 45s），轮询按时间触发，只等静默看不出来 |

分组与计量：

- 分组键是「方法 + 路径模板」：会话 ID、UUID、数字 ID、长随机串归一为 `:id`；查询参数不进键，出现过的参数名组合记在 `queryKeys`，不带参数的调用记成 `(无)`（带参与不带参混用的接口，去掉其中一种调用时对比才看得出）。构建产物文件名里的哈希归一为 `[hash]`。
- 类别：`api`（`/api/*` 与 `/config.json`）、`socketio`（socket.io 的握手 / 长轮询 / 发送，单独分类）、`document`、`static`、`external`（其他域名）、`other`。
- 字节是响应体的传输大小（压缩后，来自 `request.sizes().responseBodySize`）。
- WebSocket 单独统计：窗口内新建连接数、收发帧数与字节、按 socket.io 事件名分组的次数。心跳、ack 用 `[ping]`、`[ack]` 这类名字标出。
- 来源跟着场景走：每个场景自带 `source`（前端 commit、生成时间、后端版本、`/api/config/public` 状态）。过滤重跑（`pnpm record`、`-g "S1|S2|S3"`）会读回已有 JSON、只替换跑到的场景，其余场景保留原来的来源；顶层 `meta.lastRun` 只记最后一次写文件的运行跑了哪些场景，汇总表里「最后一次运行产出」一列据此标出沿用的场景。
- 对比表逐字段比较 `groupRequests` 记下的全部字段（次数、字节、状态码分布、查询参数组合，以及以后新加的字段），任一变化就列出该接口，「其他变化」一列写明变化内容，例如 `状态码 200×3 → 200×2, 401×1`、`查询参数组合 +cursor&limit −limit&offset`。首次/末次时间每次运行都不同，默认不参与比较，`--all` 时才比较并展示。和不记录 `(无)` 的早期报告（场景来源里 `recordsNoQuery` 不为 true）对比时，`(无)` 不参与比较，表里会注明。默认不列静态资源。WebSocket 一侧同样逐字段比较：收/发帧数与字节、按事件名分桶的次数与字节（以及以后新增的统计字段），有变化时在场景下列出，例如 `收 turn:events 24→22`、`发 chat:send 1→2`、`收字节 122.6 KB→93.3 KB`；心跳 `[ping]` / `[pong]` 也照实列出，它随记录时长变化。每个场景标出前后两份各自的来源，后端版本不同时会注明。

## 截图

页面：首页、聊天页（工具卡 + 计划面板 + 未作答提问卡）、软件工厂（项目列表 `/projects`、项目首页、对话、任务看板、文件、版本记录、发布，合成账号下的合成项目，见下）、设置对话框各页签（偏好、我的资料、设备与连接、环境变量、API Keys、关于；按账号实际能看到的截）、技能页、知识库页、实时数据页面（定时任务日历与列表、应用市场、已发布应用、协同空间、生产智能体、生产方案、技能编辑、方案、我的记忆，合成账号下的合成数据，见下）、管理员页面（运营中心总览、LLM 观测、会话控制台，统计接口换成冻结数据，见下）、`<blade-chat>` 示例页。每页 `light`（1440×900）、`dark`（1440×900）、`mobile`（390×844 浅色）三种。

稳定性处理：

- 时间冻结在 `2026-09-25 10:00 +08:00`（`page.clock.setFixedTime`，只固定 `Date`，定时器照常），问候语和「x 小时前」不会随运行时间变。
- 关掉 CSS 动画、过渡和光标闪烁；截图时 Playwright 再停一次动画。
- 遮罩：侧栏会话列表的整个滚动区（每次 S4 都会新增会话）、服务端版本号、「关于」页的系统信息、设置弹窗里的列表（API Keys 表：key 首尾片段属于账号凭据，「最近使用」随使用变化）。
- 生产智能体列表里每个角色的编号（`abr_` 开头，按账号生成的随机串）也遮住。
- 截图里除遮罩区域外不能出现真实账号的业务内容。聊天页用的是 S4 发出的合成消息；软件工厂页没有可遮罩的范围，只能用合成账号下的合成项目。
- 容差：每张图最多 `maxDiffPixels: 50` 个像素不同，单像素颜色容差 `threshold: 0.1`。按实测定：同一构建、同一后端连跑多遍，threshold 0.2 时每张图 0 个像素不同，threshold 0 时只有首页浅色有 4 个像素（圆角边缘抗锯齿）不同。50 个像素远小于一个 100×36 的按钮（3600）或一个 16px 图标框（256），可见的回归都会超出。以后出现不稳定，先找是哪块区域在抖，用遮罩或冻结处理，不要放宽容差。
- 所有页面照常比对到底，一张不一致不会跳过其余页面；失败时 `test-results/` 下有 actual / expected / diff 三张图。
- 参考图在 macOS 上生成，Linux 字体渲染不同，别在 Linux 上比对。

仍依赖后端数据的部分：技能页的技能目录（来自能力中心）、首页「已安装 N 个技能」、知识库列表。这些数据变了，截图对比会失败，属于预期；确认是数据变化后在该子项 PR 里更新基线并写明原因。

### 实时数据页面的合成数据

这些页面画的是账号自己的数据，只用合成账号 `BASELINE_SAMPLE_ACCOUNT` 登录截图，不回退到主账号；没配置合成账号时，已有基线图的用例直接失败。合成数据用 `node scripts/seed-live-pages.mjs` 通过产品接口建在合成账号下（先跑一次 `npx playwright test --project=setup` 生成登录态）。脚本可以重复执行，已有的按标题 / 内容跳过，被改过的定时任务和记忆会恢复原样。数据被删后重跑能补回内容，但记忆和协同发言会带上新的创建时间，对应截图要确认后更新基线（在 PR 里写明原因）：

| 页面 | 合成数据 | 为什么这样建 |
| --- | --- | --- |
| 定时任务 | 两条**停用**的任务「每日检查待办清单」「每周整理待办要点」 | 停用的任务不会被调度执行（不调用模型），「下次触发」固定显示「未安排」；日历只画启用的任务，所以日历是空的，另截一张「任务列表」 |
| 我的记忆 | 三条**停用**的个人记忆 | 停用的记忆不会注入会话：S4 录制样本要求合成账号没有生效的记忆，命中次数和「最近使用」也不会随使用变化 |
| 协同空间 | 协同空间「待办清单协同」，只有合成账号一个成员，两条发言 | 没有智能体成员，发言不会唤醒任何智能体 |
| 方案 | 不另建，用软件工厂合成项目的那条对话 | — |
| 生产智能体 | 不另建，内置角色列表 | 角色编号按账号随机生成，已遮罩 |
| 应用市场、已发布应用、生产方案、技能编辑 | 空状态 | 发布应用要改软件工厂合成项目（会改动已有工厂基线）；建生产方案、技能编辑会话都会新建会话、起沙盒 |

截图时时间冻结在 9 月 25 日，这些数据是 9 月 26 日建的，页面上显示的是创建时的绝对时间，不随运行时间变。box 上别人往应用市场发布应用、给合成账号共享角色 / 技能记忆时，对应截图会变，属于数据变化。

### 管理员页面的冻结数据

运营中心总览、LLM 观测、会话控制台（管理员视图）展示的是全平台统计和所有用户的会话，换哪个管理员账号看都一样，建合成管理员账号解决不了数据问题。这三页用主账号登录，统计接口在浏览器里换成 `lib/admin-fixtures.ts` 的固定合成数据（`page.route`）：`/api/admin/dashboard/summary`、`/api/stats/cache`、`/api/sessions/console/snapshot`、`/api/sessions/console/users`。登录、权限判断和页面框架仍走真实后端，截图里没有真实统计和真实会话。这几个接口的字段变了要同步改 `admin-fixtures.ts`。

没纳入的：运营中心的其他页签（趋势、模型与服务等）不在 #3107 范围内；会话控制台普通用户视图（列表，只有自己的会话）每次 S4 都会多一条会话，没纳入。

`<blade-chat>` 示例页用 e2e-sdk 的协议级 mock 后端（`e2e-sdk/mock-server.mjs`）和 `e2e-sdk/fixtures/static.html`，不需要真实后端。需要先有 `apps/web/public/sdk/blade-agent.js`（`pnpm --filter @blade-hq/agent-react build:embed` 或内置 Web 的完整 build 产出）。

### 插件侧栏（手动）

插件侧栏跑在 Chrome 扩展里，Playwright 自动化成本高，按下面的步骤手动截图对比：

1. `pnpm --dir web --filter @blade/browser-extension build`
2. Chrome 打开 `chrome://extensions`，开启开发者模式，「加载已解压的扩展程序」选仓库的 `browser-extension/` 目录。
3. 点扩展图标打开侧栏，登录同一个后端和账号。
4. 分别截：未打开会话时的侧栏、打开 `BASELINE_RICH_SESSION` 会话后的侧栏；浅色和深色各一张。
5. 与重构前的同样截图并排比对，差异写进 PR 描述。

## 会话录制

**会话样本只能用专门的合成账号录制。** 样本收录一次会话的全部 socket 帧和 REST 历史，里面有模型正文、工具参数与结果、上下文注入（记忆、技能、偏好）——录制账号有什么，样本里就可能有什么。靠脱敏规则枚举敏感内容永远补不全（`curl -u user:pass`、PEM 私钥块……），所以从数据来源上限制：

- 合成账号是专门建的**普通权限**账号，没有生效的记忆（实时数据页面截图用的三条记忆都是停用的，停用的记忆不注入会话）、没有私有项目、没有手动创建的 API Key 和外部凭据（平台给每个账号自动建的那把沙盒用 key 除外），只用来跑 S4。box 上是在 blade-oauth 管理界面（`http://box:19100` → 用户管理 → 创建用户，用户类型「个人用户」，用户名只能含字母、数字、下划线）建的，凭据只放本地 `.env`。
- S4 写样本前调用 `/api/auth/me` 核对（`lib/sample-account.mjs`）：当前账号必须等于 `BASELINE_SAMPLE_ACCOUNT`，且 `is_admin` 明确为 false、不带管理员角色。不满足时不写样本、用例失败，注解里写明原因；S4 的请求统计照常保存。
- 写样本前还要求：这次录制覆盖了必需的事件类别 plan_update、tool_success、ask_unanswered（模型输出不确定，缺了就不能覆盖已有样本）；回放检查点 `replay_join_at` 与断线检查点 `reconnect_gap` 都已取到（`lib/sample-checkpoints.mjs`）。运行中快照全被丢弃或录制太短时不写样本、用例失败，避免一致性夹具把这份样本的回放 / 重连路径当作不适用而静默跳过。
- 新账号第一次进首页会弹资料引导，S4 在开始记录前点「稍后再说」跳过（不填资料，跳过请求不计入统计）。
- 脱敏器（下面）只作兜底，不再为新的凭据形态继续扩充规则。

S4 在发送消息后把页面自己的 socket 连接当录制客户端：内置 Web 进入会话时发完整订阅（`event_format: "raw"`），收到的、`session_id` 为本会话的帧按顺序记下（不含 ack 与 `replayed: true` 的回放批次）。拿到会话 ID 后，测试进程每多收到 3 帧、以及收到 `chat:end` 时，请求一次 `GET /api/sessions/:id/turns` 存成 REST 快照，会话结束后再存一份完整历史。`from_frames` 在请求前后各数一次帧数，一致才采用（请求在途期间到达的帧会让内容和游标对不上，重放结果就取决于 REST 延迟）；不一致最多重试三次，仍不一致就丢弃该快照，记在样本的 `recording.dropped_snapshots` 里。这些 REST 请求走测试进程自己的请求上下文，不经过页面，不计入 S4 的请求统计。

输出格式按 `web/packages/agent-client/tests/fixtures/chat-consistency/README.md` 的 `blade-chat-consistency/v1`，写到它的 `recorded/` 目录，一致性夹具会自动纳入。`paths.replay_join_at` 与 `reconnect_gap` 只从有 REST 快照的位置里选。`from_frames: 0` 的快照是合成的空历史（会话由这条消息新建，开始前必然为空）。

S4 在 `BASELINE_S4_SETTLE_MAX_MS` 内没等到本会话的 `chat:end` 时不写样本（截断的样本最后一份快照不是完整历史，会给夹具制造假差异），用例失败并在注解里说明原因；已有样本保持不变，S4 的请求统计照常保存。

脱敏（`lib/sample-redact.mjs`，录制与 `pnpm redact-sample` 共用，同一个值在帧和 REST 里替换结果相同）：

- 凭据字段的值换成 `<redacted>`：字段名先拆成小写词序列（驼峰、全大写缩写与 `_` `-` `.` 都当分隔），最后一个词是 token / secret / password / cookie / authorization / credential / apikey 等，或最后两个词是 api key / private key / access key 等时算凭据。token 只认单数，`input_tokens`、`maxTokens`、`tokenCount`、`tokenizer` 不受影响。正反例见 `unit/sample-redact.test.mjs`。
- 删除 `_ba_observed_monotonic_ns` / `_provider_observed_monotonic_ns`。
- 与录制账号相关的上下文贡献（`memory` 用户记忆、`skill-catalog` 技能目录、`skill-recommendations` 技能推荐、`user-profile` 用户偏好）的正文整段换成固定占位文本：socket 帧里是 `context:entry` 的 `entry.message.content`，REST 里是 context 回合的 `context_content`；条目本身和 id、顺序、revision、标题等字段保留。`memory_refs[].content_preview`（`memory:inject:done` 与 REST 回合上都有）换成「记忆摘要 <id>」占位。
- 会话 ID 换成 `rec-<样本名>`，当前用户 ID 换成 `user-1`，邮箱换成 `user@example.com`，`/Users/<名字>`、`/home/<名字>` 换成 `/home/user`，被测前端与登录地址的主机名（任意端口，`localhost` 除外）换成 `backend.example`。
- 所有字符串（包括模型正文、工具参数与结果）里的三类凭据形态，只换值、保留名字和分隔符：
  - 键值：`NAME=value`、`NAME: value`、`"NAME": "value"`、`NAME='value'`，NAME 按上面同一套字段名规则判定是凭据名时才替换，所以 `max_tokens: 1024`、`token_count=3` 不受影响；未加引号且紧跟 `(` 的值是函数调用，不替换。
  - `Bearer <凭据>` / `Basic <凭据>`，不论前面是什么；凭据至少 8 个字符且含数字或 `._~+/=-`，避免把「Basic information」这类英文当成凭据。
  - `Cookie:` / `Set-Cookie:` 头的整段值（到行尾或引号为止）。
  - 正反例见 `unit/sample-redact.test.mjs`（反例包括中文句子、markdown 表格、`max_tokens: 1024` 等）。
- 已知限制：流式增量（`llm:content:delta`、`arguments_delta`）按片段分别替换。凭据恰好被切在两个片段之间时，拼起来的流式文本和 REST 里的完整文本替换结果会不同，一致性夹具会报出差异；遇到时重录一次或手工处理该样本。
- 除此之外，模型自己写的正文、工具参数与结果不做替换。

## 已提交基线的录制环境

`docs/specs/260924-frontend-refactor/baseline/` 下的请求基线与录制样本都用定型后的录制器录制，每个场景来源里都带 `recordsNoQuery: true`，四个场景都没有等待超时和未完成请求：

- S1–S3：主账号（superadmin）一次完整运行录制。
- S4 与录制样本 `s4-plan-tool-ask.json`：之后用合成账号单独跑 S4 录制（场景参数 `account: "synthetic"`，样本元数据 `recording.account: "synthetic"`，不写账号名）。换账号后 S4 请求数 48→47，差异在同版本抖动范围内，所以一并更新；WebSocket 收帧更多是因为这次模型多走了一轮（第一次调计划工具参数写错，重试成功）。样本用稳定帧游标采集：39 帧、11 份 REST 快照，`dropped_snapshots` 为空，覆盖 text、thinking、tool_success、tool_error、plan_update、ask_unanswered。
- 截图基线用同一构建、同一后端比对全部通过，未重拍。

- 前端：产品代码与 main `54693c4ed` 相同（分支上只有测试和工具改动），`pnpm --filter @agent/web build` 后用 `vite preview` 代理到 box。
- 后端：box `2610.0.1`，账号 superadmin；S2/S3 固定用 `2026-0923-0817-g1dqby15`、`2026-0923-0802-fs54shmc`，截图聊天页用 `2026-0923-1734-f2ki3o4f`。
- 空闲判定：所有普通请求结束后再安静 5s（截图 1.5s；截图等待超时直接失败，不截图也不写基线）。
- S4 会话：`2026-0923-2351-2rs0drqp`（合成账号下，录制样本来自这个会话）。
- 噪音：box 的 `GET /api/config/public` 一直返回 503（Go 侧取 Agent 配置拿到了 HTML），前端每隔几秒重试，每个场景都能看到这组 503，JSON 里 `scenarios.*.source.configPublicStatus` 记了录制时的状态。这是 box 的环境问题；对比时前后两份都是 503 就不影响结论，box 修好后要重录。
- 抖动：见上面「运行」一节，S2 的范围最大。
- 实时数据页面与管理员页面截图（#3107 补拍，前端 main `165233d1a`）：合成数据见上面「实时数据页面的合成数据」，2026-09-26 建在 box 的合成账号下。
- 软件工厂截图与 S5/S6（#3063 补录，前端 main `49053efa6`）：合成账号下的合成项目（box 上项目 5「待办清单网页」）。建法：`POST /api/agent-board/projects` 上传四个示例文件（index.html、style.css、app.js、README.md），需求写明只回复一句确认、不改文件（服务端建项目时会跑一轮首轮对话）；再启用版本记录、全部提交一次、改一行 README 留一条未提交变更，建三条指派给自己的看板任务。之后不要在这个项目里继续对话，否则截图会变。

### box 后端跟上 main（2026-09-26 起）

前端依赖尚未发版的后端接口时（例如 #3066 批量偏好、#3108 任务摘要），box 上的 `2610.0.1` 镜像会返回 404，截图和请求都会偏离。现在 box 的 ba 在 `2610.0.1` 镜像上挂载 main 的代码运行，blade-oauth 为 `v2610.0.2-beta.2`（`/api/config/public` 因此恢复为 200，上面「噪音」一条不再出现）。更新到新的 main：

```bash
# 以下命令都在仓库根目录执行，先检出要同步的 main
# 交叉编译 Go 网关（子 shell，不改变当前目录）
(cd ba && GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -o /tmp/ba ./cmd/ba)
# 按 cicd/Dockerfile 的顺序构建前端，产出 web/apps/web/dist（含 dist/sdk/blade-agent.js）
(cd web && pnpm install --frozen-lockfile \
  && pnpm --filter @blade-hq/agent-client build && pnpm --filter @blade-hq/agent-react build \
  && pnpm --filter @blade-hq/agent-vue build && pnpm --filter @blade-hq/app-preview build \
  && PACKAGE_VERSION="$(node -p "require('./packages/app-preview/package.json').version")" node ../scripts/build-sdk-static-packages.mjs \
  && pnpm build)
# 同步到 box（只放源码与产物，约 80MB）
rsync -az --delete --exclude __pycache__ core host server box:/home/ly/blade-agent-main/
rsync -az --delete docker/runtime box:/home/ly/blade-agent-main/docker/
rsync -az --delete web/apps/web/dist box:/home/ly/blade-agent-main/web/apps/web/
rsync -az /tmp/ba box:/home/ly/blade-agent-main/bin/ba
# 记下这次挂载的 commit：/api/version 读的是镜像的版本号（一直是 2610.0.1），分不出挂的是哪一版
git rev-parse --short HEAD | ssh box 'cat > /home/ly/blade-agent-main/REVISION'
# box 上重建 ba（叠加层 box-ba-main.yaml 里写了挂载清单与回退命令）
ssh box 'cd /opt/box-deploy/box-stack-test && docker compose -f docker-compose.yaml -f box-ba-main.yaml up -d --no-deps --force-recreate ba'
```

前提是 main 相对镜像没有新增 Python 依赖（对比 `uv.lock`）；有新依赖时需要换成包含它的镜像。

挂载期间报告里的 `backendVersion` 恒为镜像版本，不能用来判断两次录制是否同一后端。对比前用 `ssh box cat /home/ly/blade-agent-main/REVISION` 核对挂载的 commit，并把它写进 PR 或对比说明；两次录制的 REVISION 不同，就不能直接比较。`builtin/`、`browserd/`、`appmirrord/` 不挂载，用镜像里编译好的版本。

## 已知限制

- `vite preview` 只代理 `/api`（含 `/api-registry`）、`/config.json`、`/socket.io`。BA 另有几个动态前缀（`/frontend_config`、`/static`、`/proxy`、`/app-proxy`、`/ws`）在 preview 下不会转发。目前四个场景只碰到 `/frontend_config/settings.json`：box 上它本来就返回 404，preview 下也是 404，请求数一致。
- box 可能被别人升级或重启。每个场景都记了当时的后端版本（JSON 的 `scenarios.*.source.backendVersion`），对比前先确认前后两份的后端版本一致。

## 文件

```
playwright.config.ts          四个 project：setup（登录）、requests、screenshots、embed
tests/auth.setup.ts           登录并保存登录态
tests/requests.spec.ts        S1–S4，S4 同时录样本
tests/screenshots.spec.ts     内置 Web 页面截图
tests/embed-screenshots.spec.ts  <blade-chat> 示例页截图（mock 后端）
lib/env.ts                    环境变量
lib/recorder.ts               请求与 WebSocket 帧记录、空闲判定
lib/report.mjs                路径归一化、分组、Markdown 汇总与对比（node 脚本共用）
lib/sample.ts                 录制样本：帧筛选、REST 快照、路径选择
lib/sample-account.mjs        录会话样本的账号守卫（只允许普通权限的合成账号）
lib/sample-checkpoints.mjs    录会话样本的完整性（缺必需事件类别或回放 / 断线检查点时不写样本）
lib/sample-redact.mjs         录制样本脱敏规则（兜底，node 脚本共用）
lib/snapshot-cursor.mjs       REST 快照的帧游标（请求前后帧数一致才采用）
lib/stabilize.ts              截图的主题、时间冻结、遮罩
lib/admin-fixtures.ts         管理员页面截图的冻结统计数据
lib/app.ts                    会话挑选、侧栏定位等页面辅助
scripts/compare-requests.mjs  两份请求 JSON 的差异表
scripts/summarize-requests.mjs  由 JSON 重建 Markdown 汇总
scripts/redact-sample.mjs     对已有录制样本重新脱敏
scripts/seed-live-pages.mjs   在合成账号下准备实时数据页面的合成数据
unit/*.test.mjs               对比与脱敏规则的单元测试（node --test）
```
