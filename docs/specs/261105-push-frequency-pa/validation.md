# S6 本地验证记录

基线 `ece4c85de06ae9c64e75c2ee0852421cc639a5f5`，SW 契约固定为 PR #26 / `9b035abc`。真实联调等待 SW 合并部署；本轮不登录或改动服务器。本文的测试使用本地临时数据/模拟上游，不能作为 A5 或 I1–I5 真实整体验收通过的证据。

## 切片一：SDK 经 BA 读写频率

- 先写 `TestConnectorPushSettings` 和 SDK `push-settings.test.ts`，确认原实现失败：三种托管连接的新路径落入普通连接查询；SDK 报 `pushSettings is not a function`。再实现 Go 专属路由、Broker 与 SDK。
- Go 新用例通过：飞书、QQ/网易邮箱、认证与用户绑定隔离、部分更新、无效更新不改值、无 SW/非托管不可用、公开字段白名单与凭据不外泄、no-store。
- SDK `pnpm test`：745 通过、2 跳过；`pnpm typecheck`、`pnpm build`、`pnpm gen:types:check` 通过。公开 API 报告通过生成器更新。
- Go `go test ./internal/db` 单独通过，`go build -o /tmp/blade-push-frequency-ba ./cmd/ba` 通过。工具链使用 `/opt/homebrew/bin/go`（1.26.4），本地目录默认 PATH 的旧 Go 不适用。
- 全 server 包首次运行还发现 nginx 生成清单未更新，已运行 `ba routes --nginx` / `--nginx-map` 更新并补跑。
- `go test ./internal/host/managedconnectors/... ./internal/server/... -skip '^TestRootPreviewOccupiedPortAndUnauthenticatedAccess$'` 通过。全包没有宣称全绿，唯一排除项如下。
- 已知基线失败：`TestRootPreviewOccupiedPortAndUnauthenticatedAccess` 在当前环境返回 `busy port not isolated map[] <nil>`。按用户要求，将修改过的两个既有 Go 源文件 overlay 为 `origin/main`（`ece4c85de`）源码，仅复跑一次该用例，结果相同；未继续深挖或修改无关端口逻辑。用户提供的前期证据位于 `feat/connector-guide-and-rules` 分支 `docs/specs/261104-connector-guide-and-rules/validation.md`（本轮未另行读取）。
- Python 环境通过本地 `uv sync --frozen` 从缓存准备；未修改锁文件或索引配置。后续 uv 命令临时使用 `UV_DEFAULT_INDEX=https://pypi.tuna.tsinghua.edu.cn/simple`。

## 切片二：主会话直接调整

- 先新增 PA 失败测试，确认列表没有频率、主会话没有 `set_push_frequency`，然后实现列表扩展、共用读写服务、tRPC 方法、主会话白名单和 Skill 接线。
- PA 全量 417 项测试通过；另补结果未知后的显式重试用例，先读取核对后不重复写入，针对性 4 项通过；`pnpm typecheck`、`pnpm build` 通过。没有新增工具去停用、重置或删除地址。
- 同请求回执复用、不同参数拒绝、用户隔离、无效档位零写入、故障不删除地址、普通地址不依赖频率读取、成功发 `push` 事件均有针对性断言。正式答复仍须用 `send_user_message`；没有伪造真实 runner 验收。
- 补写旧连接身份测试，确认原实现 Go 返回 200 并触达上游、SDK 丢失预期身份；再增加 BA 的 `expected_connection_id` 查询参数与 SDK 可选参数，PA 写入携带本地托管绑定，Go 在转发前拒绝身份不符。此参数不进入 SW。
- 补改后的 SDK 全量 746 项通过、2 跳过，类型检查、生产构建、生成类型检查通过；Go 受影响包按既有基线排除项通过，`./internal/db` 再次单独通过，Go 编译通过。
- 尚未验证真实 SW 保存/调度与主会话端到端；等 S5 合并部署后再做，后续 PR 正文必须保留该缺口。

## 切片三：推送接口页设置与同步

- 先写 UI 测试确认缺少频率组件；Node SSR 因 UI 与 PA 的 React 副本不同而不适合直接渲染 Radix（生产 Vite 已有 dedupe）。改用真实 Chrome 验证生产产物；在切片二的旧构建上确认预期三处频率区、实际为零，再构建新页面验证通过。时间文案保留纯函数测试。
- 页面只按 SW 返回的 options 渲染。浏览器夹具额外提供 `2h`，证明未写死前端档位；QQ、网易邮箱都显示上游返回的默认 5 分钟。飞书机器人实时行固定显示。
- 旧页面连接身份用例先确认原实现未拒绝，再在 PA tRPC 要求页面携带 connectionId，与本地托管条目不符时拒绝；与 BA 的绑定检查衔接。主会话工具仍按用户指定连接器的当前托管条目操作。
- 本地生产浏览器脚本：`cd apps/personal-agent && pnpm build && pnpm exec tsx tests/push-frequency.browser.mjs --no-listen`。使用临时 PA SQLite、真实 PA HTTP/tRPC、实际主会话工具处理器和 SSE；BA/SW 为夹具，不调用真实 runner，不向外部服务发消息。浏览器需要本机 Chrome 和 workspace 已安装的 Playwright。
- 已通过：三种托管连接、动态档位、实际点击保存、保存期间禁用、页面刷新读回、主会话工具触发已打开页面刷新、失败保留原值、键盘方向键、不推送、暂停说明、390px 窄屏、不可用隐藏频率且普通地址仍可用。零 pageerror、零外部页面资源请求。结构化结果见 [local-browser.json](evidence/local-browser.json)。截图在 `/tmp/pa-push-frequency-evidence/{desktop,mobile}.png`，属于本地临时验收产物。
- 键盘测试按真实按键生命周期等待焦点移动后再释放，不加 sleep；窄屏截图完成布局后检查各选项组边界，不把 viewport 切换瞬间当稳定布局。
- `pnpm exec tsx --test --test-concurrency=1 tests/*.test.ts`：420 项通过。先前与浏览器/构建并行跑默认测试时，既有 mod-demo 用例失败并挂住，已停止该次测试的残留子进程；该用例单跑和全量串行均通过，未修改无关逻辑或测试配置。
- PA 最终 `pnpm typecheck`（build 内含）和 `pnpm build` 通过。生产入口 JS 从切片二的 815.14 kB / gzip 250.66 kB 变为 822.32 kB / gzip 252.72 kB；保留原有按需加载边界，没有新增重库或 CDN。
- 离线子检查补充：未配置 SW 时原实现会先调用 PAT 解析。先以三种托管连接的测试确认失败，再把 SW 配置检查放到 PAT 解析前，确保直接返回不可用且不触达凭据服务。Go 受影响包、单独 db 与入口编译在此修改后补跑。

## 尚未覆盖与后续 PR 说明

后续 PR 必须写明：本地实现依据 SW PR #26 固定契约；真实联调等待 S5 合并部署。未运行真实飞书/邮箱的下一窗口摘要、机器人实时不受影响、邮箱多封合并、跨机沙盒、生产 PostgreSQL，以及真实 PA → runner → 工具 → SW → 持久时间线并继续消费下一输入的 A5 / I1–I5 组合验收。页面刷新/SSE 和直接调用主会话工具的局部证据不能拼成这些整体验收通过。

本项无数据库 schema/迁移，也不改变 Python 热路径、SDK 会话协议或历史投影。未改变 SW 频率默认值、可选档位或数据保留语义，没有新增版本校验或兼容分支；新增读写有界等待只约束本次外部请求，不改变 SW 调度。没有 push、PR、rebase 或服务器登录/变更。

## 独立审查后修正 1：能力不可用不再返回 5xx

- 审查报告无 P1；按用户要求修复 P2。先改 Go/PA 用例，确认三种连接的无绑定 GET/PUT 仍为 503、PA 将正常 available:false 误判为“连接已变化”，再实现新能力结果。
- BA GET/PUT：可用返回 200 `{available:true,connection_id,items}`；未配置 SW、非托管或没有绑定返回 200 `{available:false,reason}`。不解析不可用连接的凭据，也不向上游请求。SDK 公开导出判别联合 `ConnectorPushSettingsResult`，PA 直接按 available 判断，移除旧 503 业务码特判。
- 真实上游 503 保留；连接失败与无效上游响应返回 502，鉴权、参数和绑定冲突维持 4xx。测试覆盖正常不可用与真实服务故障的区分、凭据服务和上游零调用、无绑定不泄露其他用户设置。
- Go 受影响包按既有基线排除项通过，db 单独通过，入口编译通过。SDK 全量、类型检查、生产构建、生成类型检查通过；PA 频率工具 5 项、类型检查、生产构建通过。最终完整验收结果在后续修正记录补充。

## 独立审查后修正 2：实时档不显示汇总时间

- 先补实时档文案与主会话工具结果测试，确认原实现分别返回“预计下一次汇总时间”和要求助手报告汇总截止时间，两个用例失败。
- 实时档正常状态显示“收到即推送”，忽略 next_push_at；暂停/未接入/待核验只说明实际推送状态，不提汇总。主会话工具结果、描述与推送 Skill 同步区分实时档和汇总档，避免只修页面。
- 频率工具/时间语义共 8 项通过，PA 类型检查、生产构建和生产浏览器通过；浏览器新增网易邮箱实时行确为“收到即推送”的断言。

## 独立审查后修正 3：补全契约档位与截图（最终复验）

- 已重新通过 gh api 核对 SW `9b035abcfc416e202435baa89c804d6633885258` 的 docs/push-settings.md。缺少邮箱新邮件 1h 是浏览器夹具漏给，页面始终直接遍历 options，没有渲染过滤或写死档位。
- 先新增 QQ/网易邮箱“每小时汇总”可见性用例，在原夹具上因不存在该选项而失败；再按契约补全飞书 personal（realtime/5m/30m）、group_digest（30m/1h/1d/off）、两种邮箱 new_mail（realtime/15m/1h）和 bulk_digest（5m/1h/1d/off）。主浏览器夹具不再包含非契约的 2h；后续工具/SSE 测试改用 1d。模拟窗口截止时间也按所选档位计算。
- 浏览器对两种邮箱分别断言新邮件三档、群发四档及关键选项可见，另验证飞书 personal 的 30m。结构化证据新增实际 presets，便于直接核对，而不只记录“测试通过”。
- 新截图覆盖 `/tmp/pa-push-frequency-evidence/desktop.png`、`mobile.png`，另提供 `netease-mail.png`：网易邮箱实时选中时只显示“收到即推送”，新邮件的 1h 和群发的 1d 均可见。截图是本地夹具验收，不代表真实 SW 推送。
- 最终 PA：`pnpm exec tsx --test --test-concurrency=1 tests/*.test.ts` 422 项全部通过；`pnpm typecheck`、`pnpm build` 通过。其后再跑生产 Chrome 脚本通过，零 pageerror、零外部页面资源请求；结果已更新到 [local-browser.json](evidence/local-browser.json)。
- SDK：`pnpm test` 747 项通过、2 项既有跳过；`pnpm typecheck`、`pnpm build`、`pnpm gen:types:check` 通过，公开 API 报告已生成更新。
- Go：`go test ./internal/host/managedconnectors/... ./internal/server/... -skip '^TestRootPreviewOccupiedPortAndUnauthenticatedAccess$'`、单独 `go test ./internal/db`、Go 入口编译通过；排除项沿用前文已核对的基线失败，不再深挖。
- 三点各自追加 commit，没有 amend。真实 SW/runner、飞书/邮箱调度和生产 PostgreSQL 的验证缺口保持不变；没有 push、PR、rebase 或服务器操作。

## 2026-11-05：78 真实验收（部署 0a06f21）

本节补充并取代前文“真实联调尚未执行”的设置链路缺口；前文各轮本地记录保留历史语境。用户授权本次登录、修改频率、主会话交互及最终恢复；未发送飞书消息，未修改容器、compose 或服务配置。BA/runner/PA 镜像均为集成分支 `0a06f21`，SW 为 PR #26 `9b035ab`，BSS 为 beta.16。通过既有 superadmin 的正常 PA SDK 授权 API 登录，不直接写登录表。SW 数据库仅以只读方式读取，解密在临时进程内完成，证据只保留频率窗口，不含密钥或凭据。

最小证据：[结构化结果](evidence/78-20261105/results.json)、[默认页面](evidence/78-20261105/baseline.png)、[每小时](evidence/78-20261105/hour.png)、[主会话每天汇总后页面](evidence/78-20261105/daily-live.png)、[恢复默认](evidence/78-20261105/restored.png)。原始记录仅存本机 `/private/tmp/s6-78-acceptance/`，未提交完整私有会话、模型推理、token 或推送地址。

### A5：设置链路通过，首次助手回执的时间表述有缺陷

- 真实页面显示一个飞书托管条目，包含机器人实时、私聊和 @ 我、其他群消息三行。个人档位 realtime/5m/30m，群消息 30m/1h/1d/off，标签与 SW 返回一致；未连接的网易邮箱不出现频率区，普通默认推送地址仍存在。
- 点击“每小时汇总”保存后，SW 加密连接状态的 `group_digest.value=1h`。窗口起点保持 `1793846723721`，BA/SW 返回 `next_push_at=1793850323721`，准确为起点 + 3,600,000 ms；刷新页面仍选中每小时。
- 主会话输入“飞书群消息改成每天汇总一次”，附加仅改频率、禁止发送飞书消息的约束。消息 `35efc0c5-710d-4f1b-8220-988f1d79c4b0` 实际作为运行中的 supplement 被 runner 消费，执行 `ex_70fd36dccd4d`。助手读取真实 list_push_endpoints 后调用 set_push_frequency。首次因漏 requestId 被 schema 拒绝，未写 SW；补齐后成功，SW revision 19→20，设置 1d，窗口起点不变，截止时间 `1793933123721`。工具持久回执存在，打开页面经真实 SSE 更新为每天，刷新仍保留。
- 发布消息 `bae52621-be94-4da4-8bfd-40767bacbc5b`（sequence 78）已进入 PA SQLite、activity_publications 与 activity_runs，绑定本次 user command `e9c28894-1199-4283-986f-c1c218d179e8` / request `34a10ff6-f431-485a-9f4e-6f7a0874e2ae` / execution `ex_70fd36dccd4d`。持久 run_end 为 completed。
- **发现缺陷**：上述时间戳实际为 `2026-11-06T02:45:23.721Z`，北京时间 11 月 6 日 10:45:23；首次助手回执却写成 UTC 10:58 / 北京时间 18:58。页面和 SW 数据正确，但不能判定首次回执时间表述通过。已 hc 报告，用户要求后续独立修复：工具返回服务端格式化时间，禁止模型自行换算。
- 下一条只读核对输入 `cec61dbe-3b0c-419f-931c-f88002418614` 被新执行 `ex_a305d5435809` 消费，读取现值后发布了正确的“2026-11-06 10:45（北京时间）”，未再次写设置；持久 run_end completed。此核对不抹去首次缺陷。
- 最后经页面改回 group_digest=30m、personal=realtime。刷新、BA GET 与 SW 只读数据库一致，revision 21；恢复截图及完整数值见证据。

### #4132 本次触达证据与边界

I1：指定输入在真实 runner 的 supplement 中可定位，工具写入成功，存在持久终态；未人为重发修改请求，漏必填参数的首次调用没有写入。I2：同一主会话后续只读输入实际继续执行并 completed。I3：真实 PA → SDK → BA → SW 读写、工具路由、send_user_message 与 SQLite 持久发布均有证据。I4：浏览器真实 SSE 刷新的 snapshot、刷新后的 snapshot 和独立 history 对首次回执全部消息字段完全一致，下一条核对回执也做实时/历史等值比较；PA 与 BA 终态均 completed。I5：本次 user command、request、execution、publication 归属已关联。环境中同时存在 PR-A 只读任务，证据只摘本次发布和对应身份，不将其他任务结果混算。

本次未执行重复网络投递、提问/恢复、压缩、附件、PA 重启恢复等其余组合场景，不把这次设置验收扩展为 I1–I5 全场景验收通过。未主动产生飞书消息，因此未验证真实摘要投递、机器人实时交付、邮箱摘要或生产 PostgreSQL；不承诺下一窗口送达。

### A6：78 只验证了部分，离线以本地测试为准

用户确认本次范围：78 上网易邮箱没有绑定、GitHub 非托管连接，二者真实 GET 均 HTTP 200 `{available:false,reason}`，request id 分别为 `c1dbab19b4bd5efca42abdb3c877543b`、`3bc95fde1b1c18b818ebf8e2bbeaff39`。页面仅飞书显示频率，普通默认推送入口可用。78 已配置 SW，未通过改环境模拟离线；未配置 SW 的完整场景以本节之前的 Go 三种托管连接测试（不可用、PAT/上游零调用）和本地浏览器不可用隐藏测试为准。

### 浏览器环境前提

独立 Chrome 访问 `http://192.168.130.78:3100` 时，原始 HTTP 非安全上下文会因 `crypto.randomUUID is not a function` 白屏。仅在隔离的验收浏览器对该精确 origin 使用 `--unsafely-treat-insecure-origin-as-secure=http://192.168.130.78:3100` 后完成以上 UI 操作，未修改产品代码/服务器；正常浏览器 HTTP 裸 IP 可直接使用尚不能宣称通过。该前提下本次频率操作 pageerror 为零。原始白屏已 hc 报告。

## 78 发现缺陷后的独立修复：工具直接返回本地时间文本

- 先在真实工具处理器测试中加入断言：list_push_endpoints 与 set_push_frequency 返回 `next_push_at_text`，且保留同一个 SW `next_push_at=1793933123721`。旧实现实跑结果 6 通过、1 失败，首个失败为 `undefined` 不等于 `2026年11月6日 10:45（北京时间）`，再实现呈现层函数和两处工具接线。
- 回归覆盖 Asia/Shanghai、UTC、America/New_York（纽约日期为 11 月 5 日），防止固定写死北京时间或忽略跨日；同时验证 set 返回的是 SW 响应的时间、原 SW 对象不被污染、幂等重试复用同一格式化回执且不多写、无截止时间返回 null。两处工具描述与推送 Skill 明确直接引用 next_push_at_text，禁止模型自行换算。
- 修复仅在本地完成；78 保持恢复后的默认频率，未修改/重启任何容器，也未将新工具结果或 Skill 部署到 78。因此原首次回执错误仍是本节真实验收发现，修复后的模型实际引用行为需要部署后再验，不能用本地测试替代。
- 最终验证：`cd apps/personal-agent && pnpm exec tsx --test --test-concurrency=1 tests/*.test.ts` 424 项全部通过；`pnpm typecheck`、`pnpm build` 通过。重新运行本地生产 Chrome 推送页面验收通过，零 pageerror、零外部页面资源请求；这是本地 PA + 模拟 BA/SW，未冒充 78 修复后复验。Go/SDK 本次没有代码或契约变化，未重复其既有检查。

## 2026-11-05：2088e32 部署后复验（普通 HTTP 与回执时间）

PA 镜像只读核对为 `dev-feat-connector-all-78-integration-2088e32`，包含 aa072064b 时间修复与 #4295；BA/runner 仍为 0a06f21，SW 仍为 9b035ab。本轮未改容器、compose、时区或服务配置，未发送飞书消息。

证据：[结构化结果](evidence/78-2088e32/results.json)、[普通 HTTP 登录页](evidence/78-2088e32/login-page.png)、[登录后头像菜单](evidence/78-2088e32/account-menu.png)、[头像按钮](evidence/78-2088e32/avatar.png)、[主会话改每小时后页面](evidence/78-2088e32/hour-live.png)、[恢复默认页面](evidence/78-2088e32/restored.png)。菜单仅截取相关区域，避免带入其他私有会话。

### #4295 普通 HTTP 白屏复验通过

独立 Chrome 使用默认启动参数，无 `--unsafely-treat-insecure-origin-as-secure`，无 crypto polyfill、属性注入或页面请求 mock。直接访问 `http://192.168.130.78:3100`，登录前后浏览器确认 `isSecureContext=false`、`typeof crypto.randomUUID='undefined'`。通过正常 PA `/api/auth/start` → 既有 superadmin 的 BA SDK authorize → `/api/auth/complete` API 登录，浏览器共享正常响应 cookie，未直接写登录表。登录后页面可用，头像菜单可打开，刷新后仍可打开；pageerror 为零，控制台无 randomUUID 错误。

控制台不是全零错误：包含 favicon/资源 404 与 `/api/accounts` 502。头像菜单能正常渲染，账号列表显示“读取失败，点击重试”，服务端返回“子账号暂时无法读取，请重试”。用户已建立 #4298 跟踪，本项不将账号列表功能算作通过；不影响本次对白屏修复的判断。截图保留实际失败文案。

### 主会话时间复验通过，已恢复 30m

- 初始 SW 只读状态为 group_digest=30m、personal=realtime，revision 21。主会话输入“飞书群消息改成每小时汇总”，附加不发送飞书消息、不改其他设置的约束；指定输入 `278d781e-4be4-423f-8a06-f9a912cfb592` 对应 command `a68db6f0-cd1f-467c-837c-4f6567dc1104`、request `e296d1e0-7505-4675-9b22-9cb608b04951`、execution `ex_0fe65b8b4f09`。
- 真实 set_push_frequency 成功，SW revision 22、group_digest=1h，原窗口起点 `1793846723721` 保留；`next_push_at=1793850323721`，准确为起点 + 1h。工具结果真实包含 `next_push_at_text="2026年11月5日 03:45（协调世界时）"`，与 PA 部署时区 UTC 一致。
- 助手通过 send_user_message 发布消息 `8d399595-8f51-4cf2-93a8-b36e69d4bc1f`，回执“预计下一次汇总时间：2026年11月5日 11:45（北京时间）”。该时间与 SW 对应的 `2026-11-05T11:45:23.721+08:00` 按分钟一致，本轮没有出现上次错误时间。真实 SSE 页面选中每小时；持久 SQLite 发布归属正确，实时 snapshot 与独立 history 消息字段完全一致，run_end completed。
- 如实保留的表述偏差：助手没有原样引用 UTC 文本，而是转述成北京时间（本次数值正确）；“修改前：每天汇总”沿用了旧会话记忆，实际修改前为每 30 分钟。故本次只判定用户要求的修改结果与时间一致通过，不扩展为“所有回执文案或严格原样引用均正确”。
- 最后经页面恢复 group_digest=30m，personal 保持 realtime；刷新、BA GET、SW 只读数据库三方一致，SW revision 23。没有再次要求模型写频率，也没有更改其他连接配置。

### 2026-11-05：推送接口按连接器折叠分区

- 托管标题改为飞书、QQ 邮箱、网易邮箱；每个已连接且支持推送的内置连接器单独分区，普通地址及创建入口归入末尾“默认推送”。GitHub 不生成推送分区。
- 先扩展生产浏览器用例，旧构建因 `.push-section > summary` 为 0 失败；实现后同一用例通过。验证分区与标题、展开/折叠、默认地址入口、SW 全量 options、保存/刷新、工具触发 SSE 更新、失败保留原值、暂停、不推送、实时文案、键盘与手机布局。无浏览器异常或外部请求。
- `pnpm build` 通过（含 TypeScript）；浏览器使用本地真实 PA HTTP/SQLite 和模拟 BA/SW，不代表真实 SW/runner 验收。截图 `/tmp/pa-push-frequency-evidence/desktop.png`、`mobile.png`。
- 频率仍使用既有 `PushFrequencySettings` 与服务端 options；不修改工具、SDK、BA 或 I1–I5 的消息消费/发布/身份机制。详情页嵌入需结合 #4301 的新页签，本次仅在集成分支完成，后续回流另见集成 merge-notes。
- PA 串行单元测试 424/424 通过；`pnpm typecheck` 通过。

### 2026-11-06：C3 后续输入未发布调查

用户授权只读 78 日志/持久数据、创建并清理隔离测试数据，不变更部署。结论：旧输入实际完成却没有用户可见答复，符合 #4132 I3 失败表现；没有该执行调用 send_user_message 的证据，不能称为 handler 执行后丢消息。已创建 main 既有可靠性缺口 [#4314](https://github.com/blade-hq/blade-agent/issues/4314)，未修改通用发布机制。

- 同一 request `945af0e6-b11c-4b4c-b30a-03c8d7c13e4f` / execution `ex_80c52b8c1054`：BA 持久 history 1161=输入、1163=普通输出，无 tool_calls；run result completed；PA activity_runs 保存答案15；activity_publications 对该 command 为0。
- `Ledger.finish` 从共同 main 基线 ece4c85de 到 b815adb 无变化，send_user_message handler 的截取哈希三者相同。b815adb 确实增加了 C3 确认提示，未改变既有发布约定；模型选择受上下文影响，不能排除新提示改变发生概率，未声称在 main 镜像稳定复现。当前 source/main 比对及线上证据见 [evidence/261106-publication](evidence/261106-publication)。
- 本地隔离 PA HTTP/SQLite 连接 78 真 BA/runner，三次简单输入与另两次计算/后续输入均 completed 且实际发布1条；没有稳定复现旧异常。尝试制造 worker 并行时模型未委派，不能算原 C3 worker 插话组合通过。两个新 BA 会话已通过正常 DELETE 接口删除，本地临时库已清理，未向用户原主会话发测试消息。
- 查询 runner/BA/PA 的 Docker 日志及当前测试 access 日志；旧容器被后续部署替换，原 stdout 时间窗已不可取。仍可现场查询的旧 BA history/run result、PA SQLite/debug 和原始验收快照是本次结论依据。没有历史模型请求完整工具清单，当前 eager include_tools 包含发送工具只能证明当前配置。
- 本机命令及原始受限日志：`/private/tmp/s6-publication-offline-20261106/run.py`（只读 SQL/API）、`live-probe.mts`、`live-background.mts`、`current-container-logs.txt`、`original-docker-log-window.txt`。导出的证据不含令牌或模型推理。未覆盖：main 镜像真实模型对照、原长历史/worker 并行组合的稳定复现、旧容器 stdout。此处不以 HTTP 成功或 runner completed 替代 I3 发布证据。

### 2026-11-06：未配置 SW 的本地降级与工具修复

本地以仓库启动脚本启动真实 Go 网关、Python、Redis、runner 进程，临时 workspace，`BLADE_SERVICE_SUPERWORK_URL` 明确为空。mock 登录及本地受控许可证 HTTP 夹具用于开发鉴权；不是生产许可证验收。PyPI 使用当前 shell 的清华镜像；仓库配置及 uv.lock 保持不变。macOS 自带 Bash 的空数组+nounset 启动兼容问题仅在临时启动副本绕过，未修仓库脚本。没有变更78配置或镜像。

发现并修复 S6 引入的真实降级缺陷：Go 正常返回 `200 {available:false,reason}`，PA set_push_frequency 却将能力缺失当成工具 isError。先写失败用例，日志 `offline-red.log` 明确失败于“unconfigured SW is a capability result, not a tool failure”。修复用领域错误区分正常不可用与实际读写故障，仅在工具边界转换成普通 `{available:false,reason}`；取消、来源校验、真实读写/未知写入失败仍走错误路径。不为未执行动作固化回执，后续配置可用时同 action ID 可重试。工具描述和 Skill 同步说明不循环重试或要求用户配置内部服务。

- 真实 SDK→本地 Go：飞书/QQ/网易/GitHub 各 GET/PUT，8次均200且 available=false。access 日志 route 为 Go 的 `/api/connectors/{name}/push-settings`，没有以 Python/模拟SW的响应代替；进程环境记录为 `BLADE_SERVICE_SUPERWORK_URL=`。
- 生产 Chrome 页面：普通系统地址和生成入口可用；无频率选择器、无频率错误提示、无 pageerror。截图 [push-offline.png](evidence/261106-offline/push-offline.png)。
- 在真实 PA SQLite 的 main 来源上下文中直接调用 list_push_endpoints、set_push_frequency、send_user_message，均无 isError；不可用结果后发布正文落库并经 HTTP/SSE 回到画面。截图 [main-after-unavailable.png](evidence/261106-offline/main-after-unavailable.png) 的文字由直接 handler 注入，**不是模型生成或 runner 完成证据**。三次 handler 各约1ms，具体结果与环境见 [result.json](evidence/261106-offline/result.json)。
- 单元回归9/9、PA全量425/425、typecheck、生产build通过；原联网频率生产浏览器用例继续通过，覆盖保存/刷新、工具SSE、失败保持旧值、实时文案、手机/键盘。
- 未覆盖：本地没有可用BSS/模型，正常创建可执行BA会话返回503，故没有运行“无SW环境完整PA→runner→发布→下一条输入”端到端。该503来自未配置的本地沙盒依赖，不是推送频率接口；没有用HTTP accepted或直接handler测试冒充 runner 验收。另有前节连接78真实runner的五次发布成功证据，两套证据分别记录，不能拼成离线端到端通过。

可重复命令：PA目录 `pnpm exec tsx tests/push-frequency-offline.browser.mjs --no-listen`（需本地8020正常启动、SW为空、mock登录/许可证开发依赖就绪）。原始命令、红绿测试、启动/Go访问日志与本地受控依赖脚本在 `/private/tmp/s6-publication-offline-20261106/`。本地临时PA库/key/cookie已删除；本地BA临时workspace已删除，Go/Python/Redis/runner及本地许可证夹具均已停止；收尾进程核对没有本任务残留。边角仅记录：初次启动的Bash空数组、缺少沙盒/许可证开发依赖，没有扩大修复范围。

### 2026-11-06：#4315 飞书网关表情开关（本地实现）

契约来自super-work#27：飞书顶层ack_reaction/ack_reaction_available，布尔偏好默认false，授权能力只读；授权不可用仍可保存true，频率options不变。PR-A说明书ed258bf48已合入本分支，问卷接线由本分支提供，原先修改表情工具组路径退出。

先红：Go代理布尔PUT得到400，日志`/private/tmp/feishu-ack-20261106/ba-red.log`；PA新增工具因item/value必填失败，问卷因旧updateRules调用失败，`pa-red.log`；生产浏览器找不到开关，`ui-red.log`。再实现：Go透传bool与公开字段，SDK同形状，工具可独立/混合修改；问卷yes开启/no关闭/skip保留，失败保留pending，重试回执不重写。无授权不自动授权/改工具组。

最终本地：BA build、managedconnectors/sessionmcp/server与独立db通过，server仅沿用用户确认的TestRootPreviewOccupiedPortAndUnauthenticatedAccess基线排除；SDK750 passed/2既有skip、类型/gen:types:check/build通过；PA445/445、类型和生产build通过。`pnpm exec tsx tests/push-frequency.browser.mjs --no-listen`真实PA HTTP/SQLite+模拟BA/SW生产Chrome通过，含开关仅飞书显示、无grant仍保存、刷新、失败原值、可见尺寸/颜色/滑块位置及原频率/手机回归。截图与结构化证据见[evidence/261106-ack](evidence/261106-ack)。本节不是78真实SW/飞书/模型验收；详情页嵌入仍在integration，后续补该面验收与部署证据。

### 2026-11-06：#4315 78部署与真实开关读写（外部私聊待发送）

集成源码559217e6c8846ff5aeab881e62cf2993d92b2654；BA/runner镜像`feat-connector-all-78-integration-559217e`，PA镜像`dev-feat-connector-all-78-integration-559217e`。两流水线成功：[BA](https://github.com/blade-hq/blade-agent/actions/runs/42181977554)、[PA](https://github.com/blade-hq/blade-agent/actions/runs/42181982753)。SW/hook-executor为`super-work:feat-push-frequency-43c609d-r2`，源码43c609d0a9cd9d4cea566f64b89c3986d93aa970；仅采用sw-push最终r2，未用作废候选。SW官方Linux全量无skip vet/race完成（222顶层/624含子测试，0失败/0用例跳过），[Linux CI](https://github.com/blade-hq/super-work/actions/runs/42182191864)通过。该SW测试结果来自交付记录，不冒充本分支测试。

切换前备份BA主/override、PA compose、SW compose，后缀`.bak-ack-20261106-073834`；SW使用现有.env镜像变量，另备份`.env.bak-ack-20261106-080010`，只更新SUPERWORK_IMAGE。精确删除本工作六个无容器引用的旧集成镜像（b815adb/c7dc1a9的BA及runner、fabf070/c7dc1a9的PA），未prune或删数据，运行中及原回滚镜像均保留。空间3.6G→7.4G，部署后5.3G。SW包SHA256=5f2724d2983ee99edda5c5707a1ca701d8f15ce2f65dab9ca7c49e47d5854b31；两端Docker显示config/manifest不同ID，已逐层、完整runtime Config、arch/revision核对一致，见证据。

五个目标服务均running、RestartCount=0；BA/runner/SW/hook-executor均healthy，PA正常健康API返回ok:true，BA公开/api/version返回feat-connector-all-78-integration-559217e。BSS/BO/BH/Redis容器ID与启动时间未变。

真实Chrome普通HTTP、无安全上下文覆盖、无BA/SW mock：推送页打开→刷新保留→详情读到开启→详情关闭→推送页读到关闭→推送页再开启→详情读到开启，七次独立BA GET均与SW实时转发状态一致。频率值/options全程未改，最终personal=realtime、group_digest=30m；SW连接feishu-72f1a3ae10b1c3db576c42e50d1438ce，ack_reaction=true、ack_reaction_available=true。pageerror=0、isSecureContext=false。截图仅截设置面板，未导出主会话正文/令牌；用正常PA/BA登录API进入现有账号，临时浏览器登录已正常退出，没有发起飞书登录或改授权。首次脚本在异步列表加载前展开导致未找到控件；补等频率面板就绪后同一正常交互通过，非产品修复。

截图与JSON：[evidence/78-gateway-ack-20261106](evidence/78-gateway-ack-20261106)，原始命令/部署/浏览器脚本与日志`/private/tmp/feishu-ack-20261106/`。已hc send t1r（turn99）通知“可以发私聊了”。未由本会话发送飞书测试消息；按用户安排等另一飞书号发送时间与可见OnIt，再核对SW日志/持久attempt claim。claim=1仅证明尝试占位，不是平台成功或可见表情。故本节不宣称真实私聊表情或消息到PA端到端已通过，也未重跑真实模型问卷/主会话工具。

### 2026-11-06：机器人来信表情语义更正（本地验证）

用户更正已写入#4315及design.md追加决策：开关统一为“有人找机器人时先回个表情”，仅私聊机器人/群@机器人，由SW以机器人身份先回OnIt再交助手；available表示机器人添加表情能力，不看用户grant。BA/SDK字段形状及yes/no/skip写入均未改；共享组件同时供推送接口页和集成分支详情页消费，工具描述/结果、问卷完成描述及Skill同步业务语义。

先失败：频率工具测试新增机器人语义断言在旧notice上失败；生产浏览器用新accessible name在旧构建找不到开关（bot-ack-copy-red.log、bot-ack-ui-red.log，位于本机/private/tmp/feishu-ack-20261106）。修改后频率/问卷27项通过；PA全套445/445、含类型检查的生产build通过；SDK750通过/2既有skip，typecheck、gen:types:check、build通过，public-api生成器重跑无形状变化。初次build指出新增测试可选description类型，补空值后重跑build通过。

生产Chrome、本地真实PA HTTP/SQLite和模拟BA/SW验证通过：新文案、机器人能力不可用仍保存偏好、刷新保留、失败读回、仅飞书显示、频率options/工具/SSE/移动端均通过，browserErrors/externalRequests均0。[截图](evidence/bot-ack-copy-20261106/ack-desktop.png)、[结果](evidence/bot-ack-copy-20261106/result.json)。这是本地界面验证，不是SW新bot语义或真实OnIt验收；等待sw-push新镜像后备份部署78再验。

同日主会话failed排查已只读收尾：最终错误为模型流JSON解析失败 `invalid LLM stream frame: unexpected end of JSON input`，不是工具或发布handler错误；早先上下文超限已触发压缩。main3a0104bf2相关模型代码与部署源一致，原始SSE行未保留，不能细分上游与解析器责任。精确身份/append-only调用指标与history/runner证据见[#4314评论](https://github.com/blade-hq/blade-agent/issues/4314#issuecomment-6681193036)，压缩残留另见#4321。未重试、未补发，PA时间线发布未通过的事实未改写为通过。

PR-A的机器人问卷文案6bfa5d64f已正常merge（无冲突），只涉及CONNECTOR.md及说明书契约测试；`/opt/homebrew/bin/go test ./internal/host/sessionmcp -run 'Test.*Guide' -count=1`通过，日志bot-ack-guide-go.log。handler字段与yes/no/skip接线未变。

### 2026-11-06：机器人表情语义部署与双入口真实读写

集成源49142b2ff31bdfd574810c9bf3235995e88d3ddb，BA/runner镜像`feat-connector-all-78-integration-49142b2`、PA镜像`dev-feat-connector-all-78-integration-49142b2`；[BA流水线](https://github.com/blade-hq/blade-agent/actions/runs/42193858862)、[PA流水线](https://github.com/blade-hq/blade-agent/actions/runs/42193865758)成功。SW/hook-executor已切换最终`super-work:feat-push-frequency-40dbe1e-bot-ack`，源40dbe1ed5dc6f33d86a1f1e5708a8388dc3f6c63；包SHA256=09776baf42b31e2feca3df745b79a29320d69cd9c64dc9dec6d0e4396deff8ef，load后的Config/rootfs/revision核对一致。SW Linux全量vet/race通过来自交付方记录，不代替本分支测试。

切换前分别备份：PA compose后缀`.bak-botack-20261106T092319Z`；SW compose及.env后缀`.bak-botack-20261106T092105Z`，另做SW SQLite一致性及配对key备份并检查integrity；BA主/override后缀`.bak-botack-20261106T093719Z`。只替换目标服务镜像，未清理镜像/数据，未重复恢复个人能力、登录飞书或修改授权。部署后磁盘剩余3.2G。原始部署命令与健康日志位于`/private/tmp/feishu-ack-20261106/bot-*-{deploy,health}*`。

真实生产Chrome以普通HTTP访问78、复用已有PA会话，无安全上下文覆盖，无BA/SW夹具。推送页开启→刷新→详情读开启→详情关闭→推送页读关闭→推送页开启→详情读开启；七次独立BA/SW转发读取一致。频率值/options保持不变，最终personal=realtime、group_digest=30m、ack_reaction=true、ack_reaction_available=true。新业务文案在两面显示，pageerror=0、isSecureContext=false。[结构化结果与截图](evidence/78-bot-ack-20261106)。此轮浏览器验证时PA/SW已更新、BA尚为旧559217e；随后BA/runner补换同源49142b2，不能把两阶段混写为浏览器在新BA上重测。

已hc send t1r通知可以由用户发私聊机器人或群@机器人。未代发测试消息；SW持久attempt claim不代表平台成功或用户可见OnIt，真实表情可见性仍待用户按时间核对。前节failed主会话的PA持久发布未通过结论保持不变，未重试或补发。本节不宣称模型问卷/主会话工具及完整消息到runner到PA时间线通过。

BA补换后再次核对：box-ba/box-runner-a均healthy、RestartCount=0，公开`/api/version`返回`feat-connector-all-78-integration-49142b2`，PA `/api/health`返回ok:true；已hc send t1r回报（turn130）。

### 合并前审查：保留托管地址但未配置SW

修复Codex P2（4490007221）：旧逻辑先读取实时授权，未配置SW且保留已有绑定时会提前工具报错。新增回归在旧实现明确失败（review-offline-red.log）；调整为先检查频率能力，再在能力可用时强制核对授权/连接身份。失败授权但能力不可用返回普通available=false，不删除绑定、不写设置；能力恢复而授权仍失败继续拒绝写入。针对性11/11及PA类型检查通过，后续合main后统一重跑全套/构建。证据在/private/tmp/feishu-ack-20261106/review-offline-{red,green,types}.log。

### #4301合main后的详情频率/表情回流（2026-11-06）

按用户授权正常`git merge origin/main`（main已包含#4301 dda3eb84b和目录P1独立修复#4331 ac1fe4a60），无rebase。26处冲突主要为PR-A同源历史经squash产生的重复：使用main现有详情改版/诊断/规则组件、首连最终能力及老绑定目录修复；保留本PR的Go频率入口、SDK公开形状、PA频率/表情工具和问卷yes/no/skip网关接线。CSS合并两侧来源和频率样式。未用旧SDK组件覆盖main新版行为。

按integration merge-notes带回ConnectorPushFrequency数据组件、两页面共同queryKey/写入/刷新、详情SDK pushFrequency插槽及飞书/邮箱渲染，接回onAckChange；不在前端写死SW options。合并前先复制两条集成回归到无插槽的main组件，两条均因缺少频率内容失败；补入原集成实现后两条通过（main-embed-{red,green}.log）。public-api通过`pnpm --dir web api:update`、nginx路由通过`make -C ba routes`重建，未手拼生成物。

本轮日志均在/private/tmp/feishu-ack-20261106/main-merge-*.log；后续全量检查/生产浏览器结果在提交前补齐。既有78时间线发布未通过、真实OnIt待用户核对及离线完整runner未覆盖边界保持不变。

合并后检查通过：Go BA/runner build、server/managedconnectors/feishu/sessionmcp及独立db（仍仅排除上述已确认端口基线）；SDK750 passed/2既有skip、类型/gen:types:check/build；React974 passed/21既有skip、类型/build；PA449/449、类型/生产build；BA Web生产build（在SDK生成浏览器产物之后）。新增API文档门禁指出README未介绍三个频率类型，补充使用说明后api:check通过；Web lint通过（20条既有警告）。

生产Chrome再次通过真实本地PA HTTP/SQLite配受控BA/SW：三类连接器详情与推送接口共用频率/状态、两向修改和刷新、开关读写与失败保持、机器人能力不可用仍保存、邮件隐藏、完整邮箱1h档、实时无汇总时间、工具/SSE/手机/键盘；browserErrors/externalRequests均0。[截图及结构化结果](evidence/main-merge-20261106)。此处不包含真实runner/SW/飞书验收，不改变前述未覆盖边界。
