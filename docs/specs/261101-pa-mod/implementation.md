# PA Mod implementation decisions

Scope and acceptance: [#4183](https://github.com/blade-hq/blade-agent/issues/4183), children #4184–#4189. This record does not replace the original attachments or their model/device acceptance requirements.

## Execution boundary

Generated code must not enter PA's trusted Node process or a browser DOM execution context. We chose a QuickJS WebAssembly interpreter in a disposable Node worker for backend logic and a browser Worker for view logic. Each invocation has its own interpreter context, memory/stack limit and deadline; no native callbacks, filesystem, network, credentials or module loader are exposed. The trusted host receives JSON output and separately validates every proposed business operation against the bound resource, user and request.

For the frontend, generated view functions receive state/config/data/event and return HTML/SVG plus state and an optional named action request. This is executable UI logic, not a fixed form schema. HTML is sanitized and rendered in a script-disabled iframe with CSP denying network, navigation forms and embedded frames. The parent handles selected user events. Components cannot cover the platform input/authorization/recovery surface. State lives outside the interpreter, so layout changes and worker disposal can restore it.

Alternatives considered:

- Existing Edge Runtime prototype on box: supports modules and imperative actions, but adds an independent control/runtime/data deployment and still needs cross-user filesystem/network/OOM verification. Not imported as an already-safe production dependency.
- JavaScript directly inside a sandboxed iframe: origin restrictions do not provide a bounded CPU/memory execution contract. Rejected for generated logic; a loop can stall a renderer and the recovery surface.
- QuickJS: keeps resource access in PA, no additional per-user service or network configuration. Tradeoff: code uses the small functional view/action contract; arbitrary browser DOM scripts, native Node modules and ecosystem compatibility are not promised. Rich HTML/SVG and pure bundled JS are supported; external effects pass through platform actions.

Limits are resource boundaries, not deployment configuration: backend execution rejects saturation rather than queueing unbounded workers. Reference values and input schemas live in code.

## Initial implementation evidence (superseded by acceptance below)

| Area | Evidence | Status |
|---|---|---|
| Config persistence/owner isolation/conflict/restore | `tests/mod-store.test.ts`, cf1e0e675 | Local pass; browser switching/performance pending |
| Frozen source/lost ACK/default Context clear | `tests/mod-context.test.ts`, b59eed187 | Local pass; real runner/compaction pending |
| Question provenance | Existing `tests/ask-user-question.test.ts`, 23 cases | Local pass; Mod-specific native source device run pending |
| Backend isolation | `tests/mod-execution.test.ts`: native globals absent, loop/memory interrupted, next call works | Local pass; box and resource authorization pending |
| Browser isolation | `tests/mod-isolation.browser.mjs`: real Chrome, interaction, stripped scripts/links/frames, CSP network denial, loop interrupted, recovery responsive | Local pass; installed-client integration pending |

No item above claims completion of the three attachment scenarios, organization sharing, DeepSeek generation or final device acceptance.

## Organization distribution

Invitations are single-use, expire after three days, and only their hashes are stored. Accepting a used invitation never restores removed membership. An administrator's outstanding invitations lose effect when that administrator loses authority. Invitation links use a URL fragment so the token is not included in HTTP request URLs.

Publishing snapshots the configuration and component definitions. Installing creates an independent Mod with fresh instance identities and pinned component copies. Unshared data sources become empty, personally owned sources; explicitly shared sources retain their original ownership and are authorized by current organization membership. There is no silent transfer of data ownership on publication or on leaving an organization. Data owners can withdraw their grant; organization administrators can withdraw access, but cannot expand another owner's data grant. Configuration publishing and resource write permissions are separate.

Local organization tests include removal while a generated action is in flight: membership is checked again before committing, and that write is rejected. The later two-client/device result is recorded below.

## Preview and restoration discovered during the real run

The sandbox cannot use the user's PA login. A preview link now carries a 30-minute, hashed, draft-scoped capability in its fragment. The preview API accepts only that draft's instance IDs and test namespace; it cannot authenticate the normal PA API or change the binding. Test approvals affect only simulated test data. The original authenticated PA still owns live approvals.

Accepted actions retain their immutable binding when the UI panel is removed or the Mod is archived. Resource authorization is checked again at commit; removal from an organization still revokes access. New UI actions on archived or removed panels are rejected. Mount/data/result refreshes never replay writes.

Display preferences (pane order, visibility, active tab, size and expansion) have a separate revision from code/config versions. Component state and input drafts are stored per user and Mod in browser storage; tab state takes precedence and a fresh browser session falls back to the persisted local copy. This provides local restart restoration, not cross-device synchronization of unsaved drafts. Incompatible component state formats retain the old instance rather than clearing its contents. Copying creates new instance IDs and empty personal datasets; it does not silently duplicate private business records.

Box verification uses a separate packaged PA container on port 3113, independent data and verified test accounts. Chromium 151.0.7922.34 runs headed on Xvfb on the physical box; this is not evidence of a Mac desktop or physical mobile client. Ten Mods with three builtin panels completed 100 switches (P95 62.3 ms, max 156.9 ms), and a fresh browser context restored in 440.3 ms. The test account had zero commands before and after switching. Screenshots exposed overlay problems, fixed and visually rechecked. These measurements supplement, rather than replace, the three generated business scenarios.

Current local validation: all eight Mod suites, 56 question/configuration/ledger/store cases, typecheck and production build passed. Browser isolation covers checkbox events, stylesheet retention, missing host globals, denied outbound network, CPU interruption and usable recovery. Actual BA worker session reports model `deepseek-4.1-flash`; provider trace attribution and complete business scenario acceptance remain pending.

Two-account headed-client organization verification passed on box: invitation acceptance, immutable installation, persisted shared reads, denial of read-only writes, an updated writable grant producing one shared record visible in both clients, member removal, and rejection of the already-used invitation. This used a small independent counter fixture, not the three business scenarios.

Model attribution: the actual worker's persisted run specification and session header both select wire model `deepseek-4.1-flash`. The platform's saved runtime configuration maps that model to provider `default` (name `ba`), endpoint `https://llm.bladeai.com.cn/v1`. This confirms the configured wire target; no claim is made about an upstream vendor's private model implementation. The unrelated local gateway trace database has no matching session and is not used as attribution evidence.

Review-driven cross-client checks: live dataset writes and approvals notify the dataset owner, direct grantees and current organization members; draft namespace changes notify only the preview owner. Two fresh browser contexts verified shared record refresh after publication requests had settled. Display preferences reconcile their own revision independently of config revisions, and stale local edits submit the revision actually displayed. Two independent contexts verified hide/show, preserving another window's edits, and resizing. Visible-panel projection is shared by the UI and submitted Context, including ordered-tab fallback.

Lost-response browser test: after the real server accepted a send, the browser response was deliberately dropped, the user switched Mods, returned, changed the displayed notes and refreshed the page. Retrying retained the original request ID and frozen Mod snapshot. The actual DeepSeek response cited the original note (`猎户座749`), with one PA command, one persisted user message, one consumed runner user entry, completed execution `ex_b664e6e862f8`, and the same source Mod on the persisted reply. Pending request identity and its recovery draft now persist per Mod alongside the local view; a confirmed response removes that pending identity. This validates a basic input path and does not replace the three business scenarios.


## Final platform and business acceptance

The implementation and evidence remain tied to #4183 and PR #4191. No Python/Go runtime or shared SDK chat semantics changed. PA uses the existing durable command, tool, activity and native question paths (I1–I5), rather than a second conversation lifecycle.

Box runs the production package in an independent container, with independent validation accounts and data. All four original attachments were downloaded, hash-checked, and uploaded through the real PA client. The configured wire target is DeepSeek `deepseek-4.1-flash`; it created the three business components, previewed and enabled them, then revised their existing identities. It also created and revised a fourth pricing component (100 × 3 at 20% gives 360; the new +5 percentage points button gives 375), preserving entered values and other Mods.

Durable evidence is stored in `~/artifacts/issue-4183-review/validation` on the development machine; original headed-browser videos and scripts remain in `/home/ly/large-artifacts/pa-mod-4183` on box. Private preview capabilities, browser cookies and organization invitations are excluded from public evidence. The invite-only delivery organization publishes pinned copies of the three examples without sharing the original live datasets.

| Contract | Actual evidence |
|---|---|
| Frozen input and reliable retry | `map-retry-storage-runner-summary.json`: real server ACK dropped, switch to writing, change B to A, refresh and retry; one PA command, persisted user message and runner consumption; original reply B, next input A |
| Native questions and scheduled work | `map-question-summary.json`, `map-schedule-summary.json`: answer from writing resumes original map/B; next input sees writing; scheduled task retains map/B and stops itself after delivery |
| Long view state | `long-notes-summary.json`: two 13,000-character notes send successfully; original full tails read through `mod_view_read`, restored after refresh |
| Enterprise facts and real effects | `enterprise-summary.json`, `approvals-summary.json`, `expiry-summary.json`: changed stock/deadline/system availability affect judgment; partial authorization creates only a transfer receipt, rejection/expiry/failure create no action receipt |
| Map review and source isolation | `map-live-summary.json`, `source-scope-summary.json`: A/B/clear, conflicting 135°/315°, persisted doubt, withdrawn support and source outage; separate datasets do not share same-named event facts |
| Intelligence over time | `intel-summary.json`: only arrived evidence at 0–39 minutes; forwarded origins, retraction, conflict, correction to quantity 7 and human review; one cross-source error was observed, corrected with explicit source scope, and independently retested in `source-scope-summary.json` |
| Outage and recovery | `source-clock-summary.json`: isolated copy at 0/6/12/18/24/30; manual outage persists, sync freezes at H+6 then updates at recovery H+30; exactly five advance writes, no view writes, original scene remains H+39 |
| Final generated interfaces and recovery | business-final-summary.json: all three active business Mods retain selection/zoom/layers and unsent input across rows/tabs/columns, Mod switches, refresh and version restore; component/instance/data-source identities and business records/receipts remain unchanged |
| Pinned business template installation | delivery-install-summary.json: second account joins the delivery organization and installs all three pinned examples; fresh instance/data-source identities, owned empty datasets at H+0, no original plans and zero added model commands |
| Persistent failure and restart | `audit-recovery-summary.json`: failure remains queryable by original request and plan after container restart; actual model cites failed operations, with no false delivery receipt |
| Resource and client boundaries | `isolation-summary.json`, `preview-navigation-summary.json`, `organization-summary.json`, `conflict-summary.json`: CPU interruption and usable recovery; same-document preview scope changes; two-account grants/revocation; stale displayed revision rejected |

Long view states are stored in the existing original command, not a parallel snapshot store. Only a bounded visible projection enters Context; deferred panel state/config is read by request ID under owner authorization from that original command and immutable config revision. Hiding a panel cannot make valid saved content block chat.

Source sync time is separate from fact mutation time. Ordinary cache reads and outage ticks do not claim a successful sync. The simulated timeline changes source availability only when crossing its outage/recovery points; arbitrary ticks cannot silently clear a deliberately injected outage.

Recovery changes code/config, not business history. The actual test withdrawals and partial-transfer receipt remain intact. A late model follow-up misread frozen UI state and a not-yet-arrived event as a new defect; it was explicitly corrected and its redundant run stopped, rather than restoring valid history. The two actual component-fix executions completed before that redundant follow-up.

Limits: the device is physical box with headed Chromium/Xvfb, not a Mac native app or physical phone. An old long development worker had automatic compaction failures; these are not reported as successes. The main conversation separately completed a real manual compaction and subsequent business inputs. The container is an isolated acceptance deployment, not a formal beta release or an upgrade of existing shared services. PR merge follows the repository's high-risk-change review gate.
