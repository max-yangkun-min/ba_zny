# 按可信用户隔离 HTTP 执行容量（#2435 B2）

## 范围与插点

保持 nginx 的 Go/Python 分流。Go 的同一个 Budgets 实例覆盖实际原生 handler 及配置了 owner 路由的 session 请求：owner 源端在 routing DB 查询前取得全局名额，持续到完整远端响应结束；本地 handler 复用请求 context 内的同一 lease，不重复计费。既有 auth.Client 成功解码 whoami 返回的 user_id 后登记用户名额，同请求重复登记幂等，不新增 whoami 或认证缓存。owner 源端不额外鉴权，目标组件仍按原认证结果登记用户；同一用户分散请求多个owner仍可能占满源端64个普通名额，本切片不宣称源端用户名额或跨owner公平队列；context lease 不序列化为请求头。非 session 的开发 fallback 保持透明转发，由 Python 处理自己的预算，不在 Go 本切片的容量界内。

Python 在 FastAPI 外层 ASGI middleware 持有请求名额；ApiKeyAuthMiddleware 已验证用户后、auth_setup 的 API key state / SDK cookie/header/query-token 两个成功分支登记可信用户，登记必须早于license检查或下游凭据查询等IO。SDK 自带登录/回调/me 等认证路由单列认证容量，不为了取得用户预算再做一次验证。whoami 不占业务容量，继续使用 B1 的独立鉴权桥容量，避免嵌套争抢。

普通执行、控制/停止、认证、Socket.IO HTTP polling 使用独立池。只根据真实已知路由识别停止/取消，不按任意 stop 后缀或 Upgrade 头豁免。真实 ASGI websocket 不占 Python HTTP 在途，Socket.IO HTTP polling 用有限 transport 池，不无限豁免整个路径。Go 的session transport（owner代理或单实例开发fallback）只将精确 GET `/api/sessions/{id}/browser/stream` 和 `/api/sessions/{id}/app-mirror/stream` 归入独立 transport64 池，握手及升级后的完整代理连接都占名额，不看 Upgrade 头豁免普通路由。其它非 session WebSocket 开发 fallback（如 `/proxy`）保持旧转发语义，不在本切片上界内。传输池在外层 Socket.IO 包装处接入，复用同一预算实例。

取得全局名额后才允许验证；取得用户名额后才进入业务。超额立即 429 + Retry-After: 1，无排队，不会积累后台工作。全局名额在整个 HTTP 响应/流式 body 完成、异常或取消后释放；用户表在最后一个请求结束时删除对应条目，内存随在途请求有界。

## 响应与边界

继续使用既有 CORS Origin/credentials 配置，仅将 Retry-After 加入 expose_headers。CORS 包住 API key 的提前拒绝，准入层提前拒绝使用同一 CORS 配置。Go 利用 B1 的错误契约返回局部用户预算拒绝；不自动重放 POST。

预算按实例/组件计算，不是集群全局。Go 与 Python 两套用户名额可相加，跨 owner 代理会占用实际执行/传输组件的资源。该切片约束 HTTP 在途，不能抢占 CPU，也不限制已脱离 HTTP 生命周期的 agent/后台任务；快速请求 QPS、公平队列及实际生产 SLO 仍需 #2435 后续容量实验。

## 验证与默认值

以离线冷登录并发样本、单用户长请求洪峰+另一用户正常请求、普通池饱和时停止请求、取消/异常/流式收尾、同请求重复身份登记、多个用户全局饱和实验确定少量内部常量。不新增环境变量。具体候选结果与最终值在实现验证后记录，不把离线值冒充生产 SLO。

## 可观测性

Go/Python 复用各自进程日志输出 `http_admission_rejected` 聚合 JSON，首次拒绝即安排10秒定时刷新，即使洪峰已经停止也会输出，正常运行时最多每10秒一次。字段包含组件、固定请求类别（ordinary/control/auth/transport）、global/user 拒绝次数和最多 32 个用户/固定 route family 样本（app-cli、app-mirror-health、ls、observability 等）；样本溢出次数单列，不把任意 URL 或用户作为无界指标标签。超长用户 ID 用 SHA256 标识，用户日志不包含 token/cookie。前置全局拒绝尚未验证身份，因此不猜测用户。Go 的单个日志任务完成前不会派生新的日志任务；Python 在 lifespan 结束时刷新剩余聚合。

## 离线候选结果（2026-09-08）

复现命令：

```sh
PYTHONPATH=core/src:host/src:server/src uv run python scripts/bench_http_admission.py
```

实验使用真实 SDK/用户库和现有身份依赖，验证器是 20 ms 离线桩；在业务响应期间用事件保持占用。它不是生产浏览器抓包。控制动作只替换执行体，transport 实验只模拟同时在途的 HTTP polling，不冒充 Engine.IO 帧或真实网络联调。

普通池候选结果：每用户 5/10 在 20 请求冷登录窗口分别拒绝 15/10 个；20/40 均全部接受，选择最小的 20。全局 40 在三个用户各 20 个请求时拒绝 20 个，额外正常观察请求也收到 429；64/80 均接受 60 个且观察请求成功，因此选择 64。

最终普通池在单用户 200 请求洪峰中接受 20、拒绝 180，仅 64 个请求进入验证器；另一个正常用户得到 200，耗时约 23 ms（包含 20 ms 验证注入），停止请求得到 200。所有样本取消后用户记录和在途数归零，重试恢复 200。

控制样本：同一用户两个并发停止请求，用户容量 1 接受1/拒绝1，2/4均接受2；四用户各2个停止请求，总容量4接受4/拒绝4，8/16均接受8。控制池自己饱和时新增停止仍会429，独立普通请求继续200；它不是无限豁免。transport HTTP样本为64个在途请求，32容量接受32/拒绝32，64/128均接受64；各组的普通观察请求和停止均200，取消后恢复200。

最终内部常量为普通 64/每用户20、控制8/每用户2、认证20、transport64。Go owner stream 池沿用64的传输容量候选；真实101回归验证隔离和生命周期，不据此承诺64条生产WebSocket的资源SLO。Python 上界为 156 个普通/控制/认证/HTTP transport 名额，加独立 B1 whoami20；Go 原生及 owner 源端共用普通64/控制8，另有精确 session stream 的 transport64，总计136。两组件合计312个在途名额/实例；这是被纳入这些池的占用总数，不是唯一业务请求数（跨 owner/组件一条请求会分别占用每跳）。 B1 的缓存验证/初始化刷新另有独立20个任务名额，前台singleflight和SWR后台刷新共用，不计入这312个HTTP/代理生命周期名额；因此不能描述成332个HTTP请求。刷新任务即使HTTP已响应，也只在任务实际done后释放；它可以与其前台HTTP等待者重叠，不是额外20个HTTP请求。非 session 开发 fallback 和 Python 真正 ASGI WebSocket 不属于该上界。认证和transport池不根据未验证身份建立用户配额。N实例最多按N倍放大，没有共享计数或认证信任头。

## 预算与协议矩阵

| 入口 | 预算 | 满额响应 | 身份来源/生命周期 |
| --- | --- | --- | --- |
| Go 原生普通 HTTP | 与 owner 源端共享组件64、每用户20 | 429 + Retry-After:1 | 原 whoami 的已验证 user_id；handler 完成/取消/panic 释放 |
| Go owner 源端普通 HTTP | 同一组件64，不额外验证用户 | 同上 | routing DB 前取得；完整代理 body 结束/取消释放，目标继续自己的用户预算 |
| Python 普通 HTTP | 组件64、每用户20 | 同上 | 现有 API key state 或 SDK cookie/header/query-token 结果；完整 ASGI 响应结束释放 |
| 控制/停止 | 每组件8、每用户2 | 同上 | 保留原鉴权，不消耗普通池 |
| Python `/api/auth/*` | 认证池20 | 同上 | 不重复鉴权取用户，不与whoami/普通池重入 |
| 私有 whoami | B1独立20 | B1契约 | 不新增公开入口，不登记业务用户名额 |
| Socket.IO HTTP | transport64 | 429 + Retry-After:1 | 独立有界池；本切片不按未验证sid/user_id建立用户配额 |
| Go session browser/app-mirror stream | 独立transport64，含升级后生命周期 | 握手前满额429 | 仅精确GET路由；不根据Upgrade头改变类别 |
| Python 真正 ASGI WebSocket | 不占Python HTTP在途 | 原协议 | 不通过Upgrade请求头绕过HTTP计数；连接/事件公平性仍非本切片 |
| version/OPTIONS及GET `/api/health` | 控制池 | 满额可429，保持公开 | 不新增版本或登录检查 |

控制路由仅包含以下已存在的形态，其他请求仍走普通池：

| 方法 | 路由 |
| --- | --- |
| GET | `/api/health`（不包含子路径或POST） |
| POST | `/api/sessions/{session_id}/stop` |
| POST | `/api/browser-extension/sessions/{session_id}/stop` |
| POST | `/api/scheduled-tasks/{task_id}/stop` |
| POST | `/api/sessions/{session_id}/background-tasks/{task_id}/stop` |
| POST | `/api/agent-board/projects/{project_id}/board-tasks/{task_id}/stop` |
| POST | `/api/daemon/instances/{instance_id}/roam/stop` |
| DELETE | `/api/daemon/instances/{instance_id}/cli-sessions/{session_id}` |
| DELETE | `/api/sessions/{session_id}/computers/{computer_ref}/exec/{execution_id}` |

原401/403及cookie清除保持；Go对鉴权上游429/503继续使用B1贯通契约。本地预算拒绝只返回429，不将其伪装成凭据失效，不重放POST。聚合日志的32条样本同时包含固定route family与用户（前置未验证时为空）；无后续拒绝时也由首次安排的10秒timer刷新，相关回归通过模拟timer到期验证。

## 复审回归

真实 Go HTTP 网络回归让一个本地 native 请求和跨两个 owner 的63个请求同时保持流式响应体；第65个请求即使 routing DB 的唯一连接被测试持有，也在DB前返回429，证明本地不双计费且源端有界。取消或正常body结束后64个lease均释放；ordinary满额时真正的browser stream 101升级仍可用，伪Upgrade普通请求仍被拒绝。目标端可信用户回归同时覆盖本地/跨owner两条链：同用户20满额时21号429、其他用户200、实际whoami调用数未增加，伪X-User-ID不影响配额。

Python真实create_app回归验证 ordinary满额时GET `/api/health`仍200、control满额时429；健康子路径和POST不借用预留池。浏览器扩展stop与普通session stop复用既有身份入口矩阵（bearer/cookie/query/PAT），验证用户普通额度满时仍可停止。

## B1 最新修复合并（2535c547，包含8e9041d41及此前服务端修复）

B2 正常合并 B1 的真实 HTTP disconnect 监测与共享刷新任务生命周期，未重建另一份缓存或预算对象。
whoami 在 B2 HTTP 分类中仍走 B1 的独立20个名额，断连取消等待者不会误取消仍有其它等待者或SWR需求的共享刷新；所有刷新入口共用额外20个任务容量。
PAT 的 AuthRefreshBusy 保留429/Retry-After，经现有CORS外层公开，不退化为401；成功得到可信用户后再由B2登记业务用户名额。B2整体请求finally负责释放全局/用户名额，不把刷新任务当成HTTP名额释放条件。
合并后联合验证私有桥、真实TCP断连、缓存刷新容量/共享等待者、用户执行预算、健康/停止、OAuth/API key/CORS及Go跨owner代理生命周期。

最终CORS合并只保留FastAPI的一次既有CORSMiddleware注册，顺序为HTTPAdmission→CORS→AuthBridgeAdmission→ApiKeyAuthMiddleware→Session；HTTPAdmission的提前拒绝单独调用使用同一cors_options的响应应用，不重复叠正常链路。Socket.IO外层socketio_only包装与普通HTTP层共享同一个HTTPBudgets对象及拒绝策略。新增断言分别覆盖可信用户拒绝与全局提前拒绝，在有Cookie/无Cookie时均只产生一个具体Origin并暴露Retry-After。

## 直接身份入口覆盖与凭据优先级

| 入口 | 最终用户预算登记 | 边界 |
| --- | --- | --- |
| `auth_setup.authenticate_request` 的 SDK User / API key state | 取得可信User即调用同一require，早于license及下游凭据IO | API key state优先于cookie保持不变 |
| `ApiKeyAuthMiddleware` | 验证后由 `_call_authenticated` 调用同一reserve；重复登记幂等 | 非最终资源身份的模板媒体query-key特例延后登记，验证/无效header拒绝/state/last_used都保持 |
| `app_dev_templates` 媒体query `sk-blade-*` | `resolve_api_key_user`成功后立即require，早于 `_hub_headers` 和Hub读取 | 原实现query-key优先于另一个有效header-key；不能提前占header用户额度导致身份冲突 |
| 模板媒体JWT query / 无query | 统一 `get_current_auth_with_query_token` | 已验证header-key state优先的既有行为不变，不为JWT Bearer额外增加验证 |
| `extension_auth._extension_auth_from_bearer` | 原Bearer API key middleware已覆盖 | `/api/auth/*` 独立20全局认证池，不额外建立用户配额 |
| `browser/routes.py` 的 `resolve_api_key_user` | WebSocket首帧身份 | 非HTTP生命周期，不放入HTTP用户池 |
| Socket.IO的直接缓存验证/本地key查找 | 连接/事件身份 | HTTP polling仅有限transport池，连接/事件用户公平仍不在本切片 |
| `/api/auth/me` API key override与SDK auth路由 | 已有API key state或SDK认证 | 独立auth20，不重复验证取业务用户配额 |
| daemon transfers的一次性票据、公开分享/匿名事件 | 沿用原票据或公开资源授权；HTTP全局容量仍受限 | 不把票据/URL中标识猜作登录用户；会话侧带用户token的transfer走统一身份依赖 |

全仓 `resolve_api_key_user` 直接调用仅模板媒体、extension_auth与browser WebSocket三处。唯一推迟middleware预算的谓词按精确GET `/api/app-dev/templates/{owner}/{slug}/media/{path}` 且query token以sk-blade开头匹配；不匹配任意token/任意URL后缀，也不跳过middleware原来的凭据验证。
真实应用回归覆盖慢license时同用户第二请求在license前429/另一用户可执行，以及真实本地query key在Hub凭据等待期间的每用户额度。媒体测试同时覆盖无其它凭据、JWT cookie、JWT Bearer、API key Bearer，预先占满另一个header用户额度仍按query用户访问，非法header API key保持401；JWT query与API key header组合仍按header用户读取。

B1最终typedBusy反馈已合入：媒体query resolver在繁忙时传播HTTP429，不误报401；browser已接受的WebSocket用1013、Socket.IO用结构化auth_busy数据。有效header API key与繁忙query-v3 key混用的回归验证仍返回429/Retry-After且不清Cookie，不触发Hub IO，也不遗留非资源用户或全局名额。B1的_CorsOptions类型直接供正常CORS及B2提前拒绝应用共用，无额外typeignore或重复配置。

B1客户端修复8e9041d41及扩展刷新代际隔离2535c547正常合并：浏览器扩展鉴权刷新遇429保留凭据并遵守Retry-After，SDK SessionHub和内置Web event bridge共同消费typed auth_busy重连策略。该同步不改变B2任何服务端池、用户登记或代理生命周期；组合验证覆盖服务器busy协议/用户预算与这三处客户端消费链。

扩展的logout/login/config/server切换会废止旧刷新代际并取消在途请求，提交旧响应前复核身份键，避免B2准入繁忙期间延迟返回的旧鉴权结果覆盖新身份；仅同步B1客户端实现，服务端预算不变。

## 未配置owner路由的单实例入口

`BLADE_AGENT_SERVICE_URL` 未配置时仍对精确GET browser/stream与app-mirror/stream应用同一transport64包装；路径谓词由admission分类和网关共用，不依赖Upgrade头或是否要查询owner表。其它开发fallback保持原语义，不为分类新增鉴权；普通HTTP的Python执行侧继续由既有HTTP池约束。局部native handler继续复用同一context lease，避免双计费。
真实连接回归同时覆盖nil owner和空currentURL：两类stream共开64个101连接，第65号429，关闭并等待完整生命周期结束后可再开64个。其它开发fallback带伪Upgrade仍保持原响应；普通native请求即使带伪Upgrade，也不能绕过已满的用户配额。

## OPTIONS优先级与Socket.IO路径归属

池选择先判断OPTIONS，随后才区分whoami、Socket.IO、auth及普通/控制路由。wrapper归属按Socket.IO路径独立判断：外层socketio_only负责所有Socket.IO HTTP（包括归入control的OPTIONS），内层负责其余HTTP；两个wrapper共用同一预算，但各请求仅由一个wrapper计费。Socket.IO实际分发绕过FastAPI内层，不能用“当前池是否transport”决定归属。

| 请求 | Python池/归属 | Go分类或所有权边界 |
| --- | --- | --- |
| 所有OPTIONS（含auth/socket.io/whoami） | control；Socket.IO外层，其余内层 | 分类同样先control；具体分发仍按原所有权，私有Go入口仍404 |
| 非OPTIONS whoami | B1独立池，不登记B2 | 私有路由不公开/不fallback |
| 非OPTIONS `/api/auth/*` | auth，内层 | 非Go自有路由由Python处理，不新建Go认证池 |
| 非OPTIONS `/socket.io/*` HTTP | transport，外层 | 非session开发fallback继续由Python接收，不扩大Go分类 |
| session browser/app-mirror stream | Python真正WS不占HTTP；普通HTTP按既有分类 | 精确GET由Go transport约束，协议所有权有意不同 |

裸rejection响应下control满额返回429且不进下游业务。生产的既有CORSMiddleware可直接回答合法CORS预检200，即使准入已拒绝；该响应不代表业务被接纳。本次不改公共CORS策略，只纠正池归属和计数，不能把旧分类错误描述成所有真实预检必然失败。
