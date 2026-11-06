# 实施计划 · 百变BA 一期

需求：[requirements.md](requirements.md) · 设计：[design.md](design.md)

## 交付组织

- 每个任务一个实现 commit。
- 分两个 PR，分开的理由是：演示 A 不依赖新的执行器和事件链路，可以先验收、先合并，尽早拿到用户反馈。
  - **PR-A「清爽对话」**：任务 1、2、3。
  - **PR-B「案件台（精简版）」**：任务 4、5、6、7。任务 4 可与 PR-A 并行开发。
- 每个任务完成后填写证据表；整体真实运行验收分别归任务 3（演示 A）和任务 7（演示 B）。

---

- [x] 1. pack 存储、原版包与 profile 计算（Go）
  - 结果：后端能保存包版本和安装状态，算出带版本号的 profile，`GET /api/profile` 可用；启用状态变化时推送 `profile:changed`；hooks 能随包进入运行。
  - 落点：新 Go 包（例如 `ba/internal/pack`）；表结构按仓库现有迁移方式；`builtin/packs/original/pack.json`；hooks 合并入口见 design §4。
  - 接口：design §2 清单、§3 表、§4 输出和 REST（`/api/profile`、`/api/packs*`、`/api/packs/reset`、`/api/packs/import`）。
  - 验收：需求 1 全部；PG 与 SQLite 都通过；新开始的运行带上/去掉包 hook（真实 runner 或集成测试证明）。
  - 不做：前端、助手工具、事件。
  - _需求：1、I1、I2、I4、I8_

- [x] 2. 界面外壳照清单摆放（SDK + 内置 Web）
  - 结果：右侧栏由注册表 + profile 决定；被隐藏的页签不再显示，也不会被自动弹出或标未读；profile 变化后无需刷新即更新；左侧导航能显示包页面（iframe）；「我的百变」设置页可启停包、恢复原版。
  - 落点：`web/packages/agent-client`（profile 接口与订阅）；`web/apps/web/src/components/layout/RightPanel.tsx`、`agent/stores/ui-store.ts`、`agent/lib/sandbox-browser-link.ts`、`agent/runtime/session-effects.ts` 等（先按 `.claude/skills/coverage-scan/SKILL.md` 找全所有切页签和标未读入口）。
  - 依赖：任务 1 的 `/api/profile` 与 `profile:changed`。
  - 验收：需求 2 全部；生产构建下冷启动与切页仍按需加载（记录构建产物或浏览器请求证据）；保留区不可隐藏。
  - 不做：包页面的数据桥（任务 6 补）。
  - _需求：2、I1、I3、I4、I8_

- [x] 3. 助手改造 BA + 演示 A 整体验收
  - 结果：lazy 工具 `pack_profile_read`、`pack_layout_apply`、`pack_reset`；内置技能 `customize-ba`。
  - 验收（真实 BA + 真实沙盒）：
    1. 用户说「把右边的浏览器去掉」→ 助手改好布局，界面在不刷新的情况下去掉浏览器页签，助手的回复说明了「仍可以用浏览器干活」。
    2. 接着让助手打开某网页查资料 → 任务完成，右侧栏没有弹出浏览器。
    3. 用户说「恢复原来的样子」→ 浏览器页签回来。
    4. 写入无效补丁 → 工具报错、界面不变。
    5. 留截图或录屏与关键日志。
  - _需求：3、7.1、I3_

- [ ] 4. 小函数执行器 packfn（Go，可与 PR-A 并行）
  - 结果：`Run(ctx, src, input, limits)` 可用，wazero + QuickJS（WASM），离线可构建。
  - 验收：需求 4 全部；死循环、内存超限、宿主能力不可用、并发调用、P95 耗时都有单测或基准测试，并在 PR 中记录数字；说明所选库及许可证。
  - 不做：与事件链路接线（任务 5）。
  - _需求：4、I7_

- [ ] 5. 事件入口、标签路由与投递
  - 结果：design §8 的完整时序：落库去重 → 运行触发器函数 → 按标签找对话或新建 → 限额 → 走现有可靠输入通道投递 → 来源卡片。
  - 依赖：任务 1（清单与安装状态）、任务 4（packfn）。
  - 验收：需求 5 全部；实时与历史投影来源卡片一致（Go/Python/SDK 三处投影）；投递重试不会重复消费同一事件；两种限额及「用户发言后清零」有测试。
  - _需求：5、I5、I6_

- [ ] 6. 包数据与包页面桥
  - 结果：`pack_record` 存储与校验；助手的 `pack_records_*` 工具；`pack:records_changed` 推送；iframe 桥 `records.list/subscribe`、`session.openByTag`；数据变化产生内部事件。
  - 依赖：任务 1、2、5。
  - 验收：需求 6 全部；跨用户、跨包读写被拒绝（测试证明）。
  - _需求：6、I2、I7_

- [ ] 7. 「案件台（精简版）」示例包 + 演示 B 整体验收
  - 结果：`tests/fixtures/packs/case-desk-lite/`：`pack.json`、`fn/court.js`（从事件内容中识别「传票」与案号）、`ui/board.html`（案件列表与期限，点一行打开该案件的对话）、`persona.md`、一个保密检查 hook（发送类工具前检查身份证号，给助手反馈）。
  - 验收（真实 BA + 真实沙盒）：
    1. 导入并启用包 → 左侧出现「案件台」。
    2. 发送一个「法院传票，案号 1234」事件 → 新建「1234 案件」对话，助手被叫醒，把案件和开庭期限写进 `cases`，案件台页面自动出现这一行。
    3. 同一去重键再发一次 → 不重复处理。
    4. 再发一个案号 1234 的事件 → 送进同一个对话。
    5. 停用包 → 页面、工具、触发、hook 消失；再启用 → 数据还在。
    6. 留截图或录屏与关键日志。
  - _需求：5、6、7_

## 证据表（每个任务完成时填写）

| 约定/场景 | 实现位置（文件/符号） | 验证证据（命令/测试/操作及 commit） | 结果/未覆盖项 |
|---|---|---|---|

| 任务 1：I1/I2/I4/I8、SQLite/PG 与 hooks | `ba/internal/pack/`、`server/alembic/versions/f4323a1b2c3d_account_packs.py`、`ba/internal/server/{packs,pack_prepare}.go` | Go pack/db/server 定向测试、Go build/vet；SQLite + PostgreSQL 16 完整 Alembic upgrade；`uv run pytest tests/test_sqlite_alembic.py tests/test_cluster_nginx_config.py -q -o addopts='' --timeout=60`：77 passed / 19 skipped | hooks 集成穿过准备入口与现有执行器；真实沙盒验收归任务 3，尚未验证；迁移日志 `~/artifacts/baibian-pr-a/task1-migration.log` |

| 任务 2：清单驱动外壳、共享入口、按需加载与隔离页面 | `agent-client/resources/profile.ts`、Web `right-tab-registry` / `use-pack-profile-sync`、`PackPage` / `PackSettingsPanel` / `ShellFrame` | SDK 全量 746 passed / 2 skipped；Web 11 文件 93 passed，补跑同步/外壳 23 passed；SDK/Web/agent-react/扩展 typecheck；SDK/Web build；37 文件 Biome、Ruff；生产 Chromium + 本地 HTTP/Socket.IO 夹具 | 冷启动未加载 Browser/Phone/Pack/Editor 重块；冷切换保留原面板；通知实时隐藏/恢复；包页 opaque-origin iframe；从包页可打开设置并恢复；0 pageerror / 0 外部请求。首屏静态闭包 3.87MB / 94块，门禁通过。证据 `~/artifacts/baibian-pr-a/task2-browser-evidence.json`、截图；非真实BA/BSS验收 |

| 任务 3：助手布局工具、原子补丁与真实演示 A | Go `pack/layout.go`、`platformtools/catalog.go`、`runner/tools/platform.go`、`server/pack_prepare.go`；`builtin/skills/customize-ba/SKILL.md` | SQLite + PG16 测试、独立 Store 并发写、lazy dispatcher→鉴权 API→真实存储集成；Go test/build/vet；226 真实 OAuth + BA + runner + BSS beta.16 沙盒，生产 Web，同一会话 `2026-1106-1028-cw9sf5bv` 四条输入均完成 | 验收1–5通过：实时隐藏、沙盒 chrome 打开网页但不弹页签、恢复、实际工具400且整组未写入；刷新历史一致。截图/录屏/请求与run终态证据 `~/artifacts/baibian-pr-a/226-*`；部署复用说明 [deployment-226.md](deployment-226.md)。真实环境为SQLite；PG16为本地测试；未改agent loop，未验证PA专属链路；扩围server回归的既有macOS失败已在未修改HEAD复现，记录[#4334](https://github.com/blade-hq/blade-agent/issues/4334)，排除该用例后其余server通过 |

| PR-A 审查1：四条布局/导航缺陷 | `pack/{profile,layout,navigation,store}.go`、原版清单、Web `nav-tabs` / `use-pack-profile-sync`；设计§4 | `PACK_TEST_POSTGRES` 显式设置后 pack 全量（含PG16与跨Store并发）和 server 定向通过；Web 5文件46项、SDK 746 passed/2 skipped；Web workspace typecheck/build、Go build/vet、Biome通过 | my-layout最终层与同序校验、商店存在/位置、固定home/chats、原版ID保护、管理员顺序及链接位置均有用例；226快查由PR-B合并本fix并部署后执行，保留其业务包，仅layout hide/show，不reset |
