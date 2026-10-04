# R07: custom QuickScenario retirement

Related to #2670; implements #3247 in BIG #3240. The newer R07 contract keeps user data, overriding the historical proposal to drop `quick_scenarios`. No migration, data deletion, deployment or machine changes occur.

## Consumer scan and boundary

- Desktop HomeContent/HomeInput, MobileHomePage, HomePage and useCreateSession shared by ChatGroupPage: remove custom selection/editor, CRUD/BladeHub editor import and `.agent/scenario/config.json` writing. Built-in four suggestions, hide/restore preference, software factory, normal messages and generic quick-send remain.
- Web agent API exports and browser-extension alias consumers: remove private QuickScenario resource; no SDK chat UI custom scenario consumer exists.
- ChatRouteBridge: stop config GET and preview URL projection, preserve unrelated localStorage bridge payloads.
- REST app/deps: unregister `/api/scenarios`, remove store construction/accessor and host store. Retain ORM and applied migration as archival schema, without an execution/storage-service consumer.
- Normal Socket.IO chat and independent GIS background chat: remove script execution, hash/runtime state, failure notification producer and obsolete timing. Solution role `init/run.sh`, AgentBizRole init scripts, ship_attack and session history are unchanged.
- Import preview: old archive files stay ordinary archive content and are not read as configuration. `scenario` remains present as null; TS SDK and Web retain legacy decode shapes with non-executing documentation. Python SDK decodes preview as a dictionary and has no scenario-specific execution path. No init_script moves to another host.
- Public BladeHub `/api/skills/scenario-resources` remains independent and unchanged.

## Evidence

Focused Python import-preview/import, GIS observer and cancellation tests, plus Socket.IO handler and GIS fake-runtime tests with legacy snake/camel script fields, verify no marker/state/notification and preserved config. Startup test seeds an archival row before application initialization and verifies it survives while CRUD routes are absent. Web component tests verify built-in prompt and factory dispatch, hide/restore and no custom affordance; generic pending session creation tests remain.

No actual user workspaces/databases were inspected or changed; historical layout samples use existing checked-in tests and temporary archives. Existing table and migration preservation is intentional, not an incomplete teardown. Aggregate checks are reported separately from focused evidence.

The real e2e cancellation harness currently fails before connecting: unchanged helper accesses removed `Engine.chat_orchestrator` at `tests/test_server_e2e.py:198`. R07 updates its two removed-init monkeypatches to block chat admission but does not repair that unrelated legacy harness.

## Verification run

- Python affected suites: 158 passed (`test_server_socketio_handlers`, `test_socketio_handlers_helpers`, `test_s1_business_observers`, `test_quick_scenario_retirement`, `test_biz_roles`). Ruff and diff whitespace checks passed.
- Web built-in/mobile/pending send/auto-title and legacy preview focused tests run separately.
- Full pnpm workspace typecheck passed, including Web, SDKs and browser-extension. Full biome lint passed with existing unrelated warnings. Public API and generated types checks passed with no report/type changes.
- Removing configuration IO and subprocess initialization reduces Python coroutine work; no replacement IO or additional hot-path awaits are introduced. Archive preview no longer reads/parses an unused member.
