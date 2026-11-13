# 实现与验证记录

## A1 #4337：凭证类别与可信来源

先失败后实现：新增 `TestPurposeCredentialCannotBeUpgradedOrRevealPAT`、`TestExternalOriginCannotBeLaunderedByDelegationOrNewInput` 首次运行因缺少实现失败。实际 HTTP 注册回归还复现了 `parents: []` 被错误当成修改、返回409；按持久规范JSON比较修复，再运行通过。

实现选择：运行凭证与后端凭证用既有服务端密钥加密认证，沙盒拿不到底层PAT。普通旧PAT不具备登记本人来源或批准能力。SDK授权记录保留用途，旧PAT及运行凭证交换只获得运行用途，不能升级。密钥在启动时缓存，新增热路径只有本地密码运算；20次暖读取测试禁止任何文件读取。内部访问BO时解封，应用/Socket.IO传输保留原用途凭证。无配对/宿主绑定或新增部署变量。

PA的命令来源独立于模型参数落库；真实用户消息与事件账本提供根证据，委派/回执继承command引用和外部原资料。合并输入保留每条来源。SDK先登记来源，再用不可变session/request绑定；其后才调用既有sendPrepared，不修改用户输入或QuestionBridge。BA派发由原Invocation的真实request查询，未知来源不视为本人；具体门禁在A2接入。这避免给可编辑Context metadata添加安全含义。

来源缺失的旧工作保守记外部；共享历史保留来源/私读影响并集，不由后续输入或压缩清除。PA旧投递单测只mock新增BA绑定传输，不能算成E2E；另有真实SQLite重开、原资料与委派用例。

| 验证 | 结果与证据 |
| --- | --- |
| Python SDK授权及凭证回归 | `uv run pytest -q tests/test_sdk_authorization.py tests/test_purpose_credentials.py --tb=short --show-capture=no`：37通过；`/private/tmp/approval-sdk-test.log` |
| Python原API key/CLI URL回归 | 用途封装断言同步后，`uv run pytest -q tests/test_api_keys_route.py tests/test_blade_cli_public_url.py tests/test_purpose_credentials.py`：51通过；`/private/tmp/approval-api-final.log` |
| BA鉴权/来源/DB/服务凭证 | `go -C ba test ./internal/server ./internal/auth ./internal/db ./internal/host/actiongate ./internal/runner/serviceauth -skip '^TestRootPreviewOccupiedPortAndUnauthenticatedAccess$'`：通过；端口条目沿既有基线排除。`/private/tmp/approval-a1-go-all.log`。最后JSON规范修复后另跑HTTP/PG回归 |
| PA全量/类型/生产构建 | 450项通过；`pnpm --dir apps/personal-agent typecheck`及`build`通过；`/private/tmp/approval-pa-all.log`、`approval-pa-build.log`。本地真实存储测试见 `tests/action-origins.test.ts` |
| SDK测试/生成物 | 原全量750通过、2跳过（既有）；新增来源传输1项通过；gen:types:check通过，public-api.md由生成器生成；`/private/tmp/approval-sdk-ts.log`、`approval-gen-types.log` |
| PG16迁移 | 仅本工作临时容器 `approval-gate-pg`，CI同版postgres:16-alpine；在server目录 `BLADE_AGENT_DATABASE_URL=… ../.venv/bin/alembic -c alembic.ini upgrade head` 空库到 `7d84b9a2c031`；RequiredRevision同步且守护通过。`/private/tmp/approval-pg-migration.log` |
| PG并发来源与启动 | `ACTIONGATE_TEST_PG_URL=… go -C ba test ./internal/host/actiongate -count=1`通过；5个独立Python进程构造UserDB均退出0，无死锁。命令脚本 `/private/tmp/approval-pg-workers.py`、输出 `approval-pg-workers.log` |
| nginx | `PATH=/opt/homebrew/bin:$PATH make -C ba routes`，从路由表生成；无手改include |

触达#4132：I1精确request关联及幂等登记，I2发送前来源绑定失败时保留原prepared请求重试，I3委派原资料，I5持久command/request映射；I4未新增运行事件或历史投影。共享宿主此步复用SDK既有发送及应用传输；审批模型/组件/实时历史在A3，PA全链路在A4。**未做新审批门禁、真实runner外发E2E、三宿主审批浏览器验收，未动78。**

## A2 — dispatch freeze and mail-first gate

- Failing-first: `TestOwnerOriginRequiresAuthenticatedPreparedDelivery` initially allowed a copied request ID (`pending=<nil> error=<nil>`); now trusted prepared queue item plus actual execution must match. Queue attestation is in the immutable enqueue transaction; changed payloads and failed attestation roll back.
- `go -C ba test ./internal/host/actiongate ./internal/host/sessionmcp ./internal/host/chatqueue ./internal/server ./internal/db -skip '^TestRootPreviewOccupiedPortAndUnauthenticatedAccess$' -count=1` passed; log `/private/tmp/approval-a2-go.log`. Additional program dispatch/transaction cases passed (`approval-a2-extra.log`). The skipped occupied-port case is the previously documented baseline failure.
- Real local MCP transport + SQLite: Agent/Web/RunProgram mail ask and external cross-place calls make zero provider calls. Owner allow (including reply after private reads) stays usable; reply requiring confirmation refuses with message_send guidance. This is controlled local verification, not live mail delivery.
- Real PostgreSQL 16: revised migration 7d84b9a2c031 → b82c16f0d933 succeeded, RequiredRevision guard passed. Five concurrent frozen-call writers produce one encrypted action + one outbox record. Five independent UserDB startup processes exit 0, no deadlock. Logs `/private/tmp/approval-a2-pg-migration.log`, `approval-a2-pg.log`, `approval-a2-workers.log`.
- SDK handler context carries host-generated innerCallId; SDK typecheck and generated public API updated. Mail delivery/decision/executor are A3/A4 work; other connector semantic adapters follow the mail closure. No deployment or real send yet. Native reply preview gap tracked in super-work#28, no SW changes.

## A3 — owner decision, durable executor and shared cards

- Failing-first log `/private/tmp/approval-a3-red.log`: owner decision/claim APIs missing before implementation. Domain regressions now cover exact digest/revision, parent rejection, idempotent same decision, conflicting decision, 72h expiry, one claim, encrypted actual result.
- Local mail closure uses real SQLite + MCP HTTP transport: pending makes 0 remote calls, owner decision + durable claim dispatches the original frozen call once, reuse rejected. `/private/tmp/approval-a3-mail-closure.log`. This is controlled transport verification, not real SMTP/PA runner E2E.
- Real auth-chain HTTP regression rejects both historical raw PAT and runtime envelope on decisions, accepts backend envelope only. Go actiongate/sessionmcp/server/internal/db passed (known baseline port test excluded), logs `approval-a3-final.log`, `approval-a3-http.log`, `approval-a3-stop.log`. Nginx artifacts regenerated.
- PG16 concurrent worker test confirms five claimers produce exactly one executing dispatch (`approval-a3-pg.log`). Network is outside transactions. An abandoned execution is marked uncertain, never resent blindly.
- SDK 751 pass/2 pre-existing skipped; generated public API/types and shared React typecheck pass. Shared card regression renders full To/CC/BCC/body/source and rehydrates identical state after unmount/reload, decision uses exact ID/revision/digest (`approval-a3-cards.log`). Web/extension/embed all render shared ChatPanel. Live refresh and reload use the same authoritative snapshots; no original runner tool-success record is fabricated. PA projection and actual delivery are A4.

## A4 — PA mail adapter, durable timeline and source isolation

- Failing-first logs: `approval-a4-auth-red.log` proves an unverified stored user publication previously became owner origin; `approval-a4-projection-red.log` precedes PA projection; `approval-a4-native-source-red.log` precedes native Web prepared-source attestation.
- PA authenticated cookies preserve actor + source_verified; historical/shared login sessions cannot become privileged after a later token refresh. Runtime SDK grants cannot establish PA login. Parent/admin approval rejected. Existing raw-token input delivery continues with unknown provenance, without weakening BA's gate.
- PA send_email resolves full actual message including From, footer, HTML and attachment bytes before freezing; pending returns error-shaped non-send for code_mode. Unit transport counters verify zero email provider requests and no email_deliveries entry before approval. Actual BA authorization/delivery is not mocked E2E evidence.
- PA projection uses encrypted SQLite snapshots keyed by approval/revision, links original request/execution/activity publication, returns terminal receipt as reliable original activity input, and does not reinterpret AskUserQuestion. Card-click and exact unique-pending 可以/不行 use the same digest/revision decision. Ordinary input does not await background approval sync.
- PA full 454 tests pass, typecheck + production build pass; final related tests cover new authority/persistence behavior. Logs `/private/tmp/approval-a4-final-pa.log`, `approval-a4-final-build.log`, `approval-a4-auth-final.log`, `approval-a4-last-related.log`.
- BA `go test ./... -skip '^TestRootPreviewOccupiedPortAndUnauthenticatedAccess$' -count=1` passed (`approval-a4-go-full.log`); post-change full affected server/actiongate and separate internal/db pass (`approval-a4-final-go.log`). PG16 concurrency passes (`approval-a4-pg.log`). SDK 751 pass/2 existing skips + gen:types:check; shared React card/chat 22 pass. Nginx route artifacts regenerated and guard passed.
- Feishu same trusted original chat/message vs cross-place, private read taint, owner ask and frozen approved dispatch covered with real local MCP transport + SQLite (`approval-a4-dispatch.log`). Dynamic unknown sends, managed-mail artifact attachments and explicit file-grant confirmation are readable refusals, not claimed supported previews; native mail reply remains scoped per super-work#28.
- I1/I2: existing PA/SDK reliable-input/continuation suites retained; new control decisions persist actual message identity and do not enter model/native-question waiting. I3/I4/I5: frozen mail transport, SQLite reopen, shared snapshot card and exact original activity linking covered locally. Real runner → PA timeline → next input and real provider delivery remain 78 acceptance items; no live send or deployment claimed here.

## Independent adversarial review and fixes

User-requested independent Codex (`hc run --bg`, `--no-daemon`, gpt-6.1-sol / medium / fast, read-only, space spb04dde537377a88a48ee3c37352c1742) reviewed baseline..b9f5792c7. Report `/private/tmp/approval-adversarial-review.md`: two P1 and one P2. No remote environment or business messages touched.

- P1 delegated/service JWT exchange: failing real authorization HTTP flow showed the exchanged purpose remained backend. Fixed the common verified claims projection to preserve typ/act, and SDK grant classification consumes authenticated claims, preserving runtime restriction through confirmation/code/native-cookie paths. Normal owner login still works. Red `approval-review-jwt-red.log`, green focused `approval-review-jwt-green-focused.log`; full SDK auth/purpose/business roles 92 pass (`approval-review-python-final.log`). No new Python IO or serial network step; checks read already verified in-memory claims.
- P1 approved private read: real SQLite + MCP HTTP regression failed with `Private=false` after approving message_get. Approved dispatch now commits private taint before any provider data can be exposed. Source DAG/session inheritance remains in the same authority. Red `approval-review-read-red.log`, green `approval-review-go-final.log`.
- P2 returning to owner: real PA account-switch HTTP regression failed when login verification disappeared. Preserve verified actor proof across the cookie switch; owner comparison still denies child/proxy decisions. Old unverified sessions do not upgrade. Red/green `approval-review-pa-{red,green}.log`.
- Additional reachable prompt conflict: old C3 text told workers to stop before calling ask tools, so no new platform card could be created. Contract regression failed first; updated main/worker/email Skill/connector descriptions to request the platform card, preserve pending identity and await independent actual receipt, with ordinary chat consent never replacing approval. Native question behavior remains for missing business details. Common shipped GitHub reads (including get_me) now have explicit host semantics so ask creates a card rather than a generic unsupported-preview error; private reads are marked on both immediate and approved routes.
- Post-fix PA all 455 pass, typecheck/build and Go sessionmcp/server/internal/db pass. Live 78 runner/provider acceptance still outstanding. P1 fixes append a new commit; previous implementation commits remain intact.

## Deployment preflight: unknown old history

A failing real-Store regression (`/private/tmp/approval-legacy-red.log`) showed that the first new verified owner input could omit pre-provenance visible history. This is relevant to 78's existing PA history. A frozen origin now carries one unknown predecessor conservatively as external/private, through delegation as well. The backend-only origin payload can initialize taint but cannot clear a persisted mark. Native prepared delivery similarly retains an unknown-history root when prior consumed queue inputs lack an authenticated binding, using indexed IDs rather than parsing history files.

PA legacy-history/delegation regression passes; real MCP transport confirms owner input with unknown old history does not receive a send exemption. Real PG16 test creates an old consumed queue row, attests a new actual execution and verifies even original-place allow remains pending (`approval-legacy-final-pg.log`). No migration/backfill or Python hot-path IO added. PA all456 tests and production build pass; SDK generated types/API and shared card checks pass. This is conservative source retention, not a claim that every old message was actually private.

I5 follow-up: a targeted regression (`approval-quoted-answer-red.log`) demonstrated that an explicit quoted “可以” to a different message could be misbound to the sole action card. Shortcut confirmation now honors replyTo: a quoted response can approve only its actual persisted card; ordinary/native question replies continue through their existing path. Both button and quoted-text decision publications retain the card reference for retry/history. Actual native-question suite and approval projection regression pass (`approval-quoted-answer-green.log`), without changing QuestionBridge.

Mixed-source regression: real local MCP transport showed that “target matches any old source place” could grant a false original-place exemption after multiple groups contributed history. Red `/private/tmp/approval-mixed-place-red.log` made an external send when zero calls were expected. The Feishu resolver now grants the exemption only when the trusted source places agree on the same connection/app/chat; mixed or unknown scope requires the frozen card. Same single original chat/no-private case remains usable. Green `approval-mixed-place-green.log`. This closes a normal multi-group source case without a new state machine or a guessed active-origin selector.

The same scope check explicitly retains `unresolved` when an external origin in the inherited graph has no trusted place. It cannot borrow a known place from another ancestor to obtain an exemption. Red `/private/tmp/approval-unknown-place-red.log`, green `approval-scope-final-green.log`. Mixed and missing proof both require confirmation; single verified original chat/no-private behavior stays unchanged.


## Independent re-review: unverified webhook targets and imported history

The same independent reviewer found two additional reachable P1 paths in `104ce0683` (`/private/tmp/approval-adversarial-rereview.md`). Both were reproduced before implementation:

- Ordinary push HTTP accepted self-reported Feishu connection/chat plus a forged raw proof; its persisted command origin incorrectly had one trusted place. Red `/private/tmp/approval-ingress-red.log`. Only the managed token path, after current BA connection identity validation, now records the reserved place proof. Arbitrary raw cannot supply it; unverified and mixed batches retain display material but grant no original-place exemption. Real HTTP + SQLite/delegation source tests pass (`approval-ingress-green.log`, 57 tests).
- The actual Go history import route restored history/assets but no queue rows, and a later owner input resolved as external=false/private=false. Red `/private/tmp/approval-import-red.log`. The Go importer now records an unknown external/private root under its existing history writer lock, before publishing imported history; source registration failure prevents import. No Python IO, history rescans, new migration or hot-path work added. `BLADE_AGENT_TEST_PG_URL=postgres://postgres:pg@127.0.0.1:55022/postgres go -C ba test ./internal/server -run '^TestRunnerImportedHistoryRetainsUnknownSourceWithoutQueueRows$' -count=1 -v` passes both SQLite and real temporary postgres:16-alpine (`approval-import-pg.log`).

These are controlled source-retention tests, not 78 provider E2E. Builds from the previous integrated source were not deployed; BA run42557558450 was canceled and the already successful PA artifact42557562061 remains unused.

Final PA full457 tests, typecheck and production build passed (`approval-ingress-pa-full.log`, `approval-ingress-types.log`, `approval-ingress-build.log`). The first affected Go run caught a shared test fixture adding user_id twice; moved import-only columns/schema into its own fixture and re-ran the affected suite. Independent final report `approval-adversarial-final.md` confirms both source-boundary P1 fixed and no new P1 within the reviewed scope.


## 78 deployment checkpoint

Final review fix9a01210b2 is integrated as497aa2234. Both development-image workflows42558426060/42558429521 succeeded; BA/runner/PA deployed, OCI source checked, restart counts0. Live SQLite migrated tob82c16f0d933 and integrity passed. Existing legacy PAT reads own approvals but decision/origin registration return403. Actual sandbox runtime, owner card approval, real provider delivery and I1-I5 remain pending human test messages and exact-send authorization. See acceptance-78.md and evidence/ for authoritative snapshots. PR4341 remains open. No mail/Feishu send performed.


## 2026-11-10 来源链修复及复审

- 修复前已失败：PA 当前输入与全历史混淆、同一私聊 open_id 原人匹配、共享卡片名称展示。独立审查另发现合并来源丢失 P1 与原生回答来源 P2，均先补失败回归再修复。见 [失败及受控跨层证据](evidence/source-chain-regression.md)、[初审](evidence/source-chain-review.md)、[复审](evidence/source-chain-rereview.md)。复审确认这两条已修复，限定范围无已知未修复 P1。
- `pnpm --dir apps/personal-agent test`：最终 461/461；`pnpm --dir apps/personal-agent build` 含 typecheck 和生产构建通过。普通用户输入/提问回答仍使用原账本，不新增平台流程。
- `pnpm --dir web/packages/agent-client test`：751通过、2既有skip；`gen:types:check`通过。共享React测试976通过、21既有skip，类型和生产构建通过。SDK与React public-api由生成器更新，PythonSDK DTO同步 history 与可选显示元数据。未改Python服务热路径。
- `go -C ba test ./... -skip '^TestRootPreviewOccupiedPortAndUnauthenticatedAccess$'` 全部通过；包含 `./internal/db`，并已单独随相关四包重跑通过。`go -C ba build ./cmd/ba`通过。端口用例为先前已确认的基线失败，本轮未修。日志 `/private/tmp/approval-source-ba-full.log`、`approval-source-go.log`。
- 临时 `postgres:16-alpine` 容器 `approval-gate-pg`（127.0.0.1:55030）：在server目录 `BLADE_AGENT_DATABASE_URL=postgresql://postgres:pg@127.0.0.1:55030/postgres uv run alembic -c alembic.ini upgrade head` 到 b82c16f0d933；`ACTIONGATE_TEST_PG_URL=postgres://postgres:pg@127.0.0.1:55030/postgres go -C ba test ./internal/host/actiongate -run PostgreSQL -v -count=1` 通过来源/历史私读及审批五worker并发、legacy历史限制。已 `docker stop approval-gate-pg` 清理。无新迁移，RequiredRevision 不变。
- `PA_ACTION_GATE_TEST=1 go -C ba test ./internal/server -run '^TestManagedPushDelegationOriginalPlaceCrossLayer$' -v -count=1` 通过。真实PA HTTP、SQLite、路由、委派、真实SDK HTTP、BA真实来源handler/用途鉴权/SQLite、队列attestation、MCP HTTP贯通：当前原群allow送达本地测试提供方一次，跨处/私读后两张卡而不调用；合并未知来源的三项均出卡、提供方零调用。SW目录/提供方为fixture、队列记录由测试预置，**不声称真实runner/model或live SW端到端通过**。
- coverage-scan：连接器普通/lazy/code_mode/MCP App共用同一派发检查；Web与扩展导入共享ChatPanel，嵌入SDK同一卡片，PA使用ActionApprovalCard。名称来自持久来源，实时与历史同路径；未知名称仍显示原ID，名称不改变执行目标。原生提问沿BA原始input_request_id映射精确command，合并输入不丢非首条来源；未知及私人历史仍保守保留。真实78 I1–I5待真人测试，未以局部测试拼成通过。


来源链修复已于2026-11-10部署78，运行source0c23d831c。BA/runner attempt2及PA镜像成功，三张镜像amd64/OCI source与健康通过，旧14卡冻结内容及状态未变，其他服务未重启。详见acceptance-78.md的当日来源链部署记录；真人外发与I1–I5不以健康替代，仍待验收。


## 2026-11-10 A2 批准后未发送修复

- 线上只读证据见 [A2批准后快照](evidence/a2-approved-failure.json)：BA已接受本人批准并领取，failed/rev4、remote_started=false；冻结from与当前身份完全一致，PA内置邮件enabled=false/keyConfigured=false。不是actor403，也不是身份指纹变化。PA send_email由Resend `https://api.resend.com/emails`、`agent-mail.bladeai.site` 独立助手身份发送，与用户的网易/QQ邮箱连接器独立；A2没有发到SW/网易，也没有provider调用或email_deliveries行。
- 真实缺陷1：prepare未检查内置服务可用性便生成审批，执行前把未启用混报成身份变更。现在工具入口在读取附件前立即拒绝，prepare也检查配置，反馈“PA内置邮件服务未配置或已停用，请改用已连接的邮箱连接器”，不生成卡；Skill和工具描述明确两类出口。执行前真实停用与身份变化仍拒绝，不替换冻结发件人。未启用的78应走现有网易连接器，不代配Resend。
- 真实缺陷2：project事务内ledger.bind→consume再BEGIN，日志反复cannot start a transaction within a transaction，整个failed卡投影与回执回滚。现在复用已按owner/session/request/execution匹配的原run身份，不重新消费/不嵌套事务；卡片终态和唯一回执命令同事务持久。共享卡片原有成功/失败/过期标签及error展示直接消费同一快照。
- 先失败：新增approval-email-execution.test.ts前7项全部失败，日志 `/private/tmp/approval-a2-red.log`（缺少配置拒绝及nested transaction）。修复后专项9项通过，涵盖冻结→批准→执行同身份成功、真实地址变化/停用拒绝、附件前立即拒绝、成功/失败/过期卡实时读取与重开存储一致、同execution不同request干扰下worker回精确原委派者，以及重建Engine后回执不重复、原run不重新消费。
- `go -C ba test ./internal/host/sessionmcp -run '^TestMailApprovalGateBeforeProviderAcrossDispatchPaths/(owner-ask|external-allow-cross-place)' -count=1 -v` 使用Go1.26通过：netease-mail的message_send在ask/外部跨处生成卡，批准前本地MCP提供方零调用，agent/Web/code_mode同门禁。这是受控HTTP/SQLite测试，不冒充真实网易SMTP送达。日志 `/private/tmp/approval-a2-netease-gate.log`。
- coverage-scan：PA工具入口、prepare与批准后台执行均查配置；PA定时同步/批准后同步/重启恢复共用project；PA卡片与内置Web、扩展、嵌入宿主消费共享ActionApprovalCard，实时和历史均读持久快照。SDK/BA接口形状、数据库schema与RequiredRevision未改，Python热路径未改。I2原执行不重新消费，I3/I4/I5卡片/回执与原身份受专项覆盖；真实runner下一输入及真实网易发送尚待部署后真人新邮件，局部mock不当E2E。

最终验证：PA全量470/470通过（approval-a2-pa-full-confirm.log），类型检查及生产构建通过（approval-a2-pa-build-final.log）。此前一轮browser.test.ts“新执行开始后，旧请求不能覆盖新修订的预览缓存”出现0!=1；单文件14/14与最终全量重跑通过，记录而不宣称已证实基线。初审唯一P2是新测试requestId太短，已修；复审限定事故范围无有把握P1/P2，见evidence/a2-rereview.md。


### A2终态部署后SDK回执契约补漏

第一版PA source99e84bda8/workflow42800857253已部署：A2 BA failed/rev4/remote_started=false及冻结摘要不变，PA原卡更新failed/rev4并落唯一receipt_command。新日志无nested transaction。实时/历史卡终态恢复得到真实持久记录支持；不是邮件发送成功。

继续追踪该内部命令发现它在SDK准备阶段失败：“内部回执未发送：附加资料格式错误或ID重复”。根因是审批回执contextAttachment只有data没有必需content；此前仅验证持久命令不足以证明可投递。现在先给worker回归加入真实AgentSession.prepareSend + prepareContextAttachments（不mock校验器），精确复现同一错误（approval-a2-receipt-red.log），再补审批终态及原因的正文。旧A2邮件和既有失败内部命令均不重放。此SDK契约测试仍不是runner E2E。

线上网易连接器只读GET确认connected/rev8，发送组current=ask且包含message_send/message_reply/message_forward，见evidence/a2-netease-readonly.json。没有调用refresh或任何发信工具。

回执SDK契约补漏最终PA470/470、typecheck/生产构建通过（approval-a2-receipt-pa-full.log、approval-a2-receipt-build.log）；独立复审无有把握P1/P2，且独立调用真实SDK核对六种终态可准备，见evidence/a2-receipt-review.md。

最终PA810e483a2已部署78并健康（BA/runner未动）；A2 BA行及旧失败内部命令未变，PA失败卡恢复、邮件0条。真实网易闭环及新回执runner身份待新测试邮件，不以健康/局部mock替代。详见acceptance-78.md最终部署及evidence/a2-final-*。
