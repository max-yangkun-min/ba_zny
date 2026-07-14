# Handoff — background.js 模块化重构（task 10.5）

> 目标：把 `browser-extension/background.js` 拆成模块（纯重构、行为不变）。**低风险机械搬迁已收尾，重构走一个 PR。剩余有状态子系统按需并入需求 8/9，不再单独做。**

## 当前状态（重构收尾）

- **分支**：`feat/browser-control-optimization`，**基于 `feat/browser-assistant-pet-v2`**（不是 main——pet-v2 才有扩展最新代码）。
- **进度**：`background.js` **4762 → 1462 行（-69%）**，动作层全部抽出、全绿。
- **已抽模块**（`browser-extension/src/bg/`）：
  ```
  util.js  cdp.js  auth.js  connection.js  indicators.js  geometry.js  observe.js
  actions/  navigate.js  cursor.js  text.js  scroll.js  click.js  drag.js  form.js  upload.js
  ```
- **测试**：`browser-extension/tests/bg-*.test.mjs` 共 15 个文件、127 项，全绿。
- **未提交的无关文件（不要动、不要提交）**：`server/.../health.py`(M)、`dev.ps1`(??)、`tests/server/test_health_routes.py`(??)。这些是 pet-v2 的在制品，全程未碰。

## 收尾决策（为什么停在 1462 行）

低风险机械搬迁（动作层）已完成——**需求 1-9 的功能主战场（geometry / click / observe / form / drag 等）都已模块化、可测**。

background.js 残留的是 4 个有状态"控制器"子系统（绑定/分组、连接传输、bot 任务、pending 导航追踪）+ chrome 事件装配 + router。这些与 chrome 事件生命周期强耦合，是 controller 层，留在中心文件有正当理由。**继续抽它们是状态机手术（重赋值状态改持有者、`connect()` 状态机改错=静默连接 bug），功能收益低。**

因此剩余步骤改为"改它时才重构它"：

```
③ 绑定/分组持有者（bindings/groupAssistantContexts/tabToAssistantGroup 重赋值状态）
   → 不做。功能几乎不碰，纯风险无收益。
④ 连接传输层（ws/wsState/reconnect/heartbeat + connect 状态机 → src/bg/connection.js）
   → 【需求 8 现场】做需求 8（连接与生命周期健壮性）时顺手抽 + 补状态机测试，不孤立做。
⑤ 错误诊断（normalizeResult/inferErrorCode）
   → 【需求 9 现场】做需求 9（错误诊断）时并入。runCommand/监听器保留在入口。
```

## 每步的机械配方（已验证 12 次，照做即可）

1. **grep 定位**（行号会漂移，一律用函数名 grep，别信文档里的旧行号）。
2. **查依赖**：`awk '/^async function FN\(/{f=1} f{print} f&&/^}$/{exit}' background.js | grep -oE "\b(候选依赖)\b" | sort -u`，确认依赖都已抽或是 chrome/内置。
3. **建模块** `src/bg/[actions/]X.js`，`export` 被 runCommand/其它模块调用的函数，内部 helper 不 export。import 路径：actions 子模块用 `../util.js`，顶层用 `./util.js`。
4. **background.js 加 import**，删原函数：小块用 Edit，大块/多函数用内容锚定 sed：
   `sed -i '/^async function FIRST(/,/^async function NEXT_KEPT/{/^async function NEXT_KEPT/!d}' background.js`（删 FIRST 到 NEXT_KEPT 之前）。删前 `cp background.js /tmp/bg.bak`。
5. **验证**：`node --check` 两个文件；`grep -c` 确认 0 残留 + 引用仍解析。
6. **写测试** `tests/bg-X.test.mjs`：纯函数直接 import 断言；含 chrome 依赖的模块，先 `globalThis.chrome = {...mock}` 再**动态 import**（因 cdp.js 顶层注册 `chrome.debugger.onDetach`，静态 import 会在 chrome 未定义时炸）。
7. **跑全量回归**（见下），全绿才 commit。
8. **commit**（等我——即人类——说提交？不，本项目约定见下）。

## 关键坑（踩过的）

- **ES module 不能跨模块重赋值**：`let x` 被别处 `x = ...` 重赋值的状态，不能裸 export。Map/Set 只增删的可以裸 export（如 debuggerAttached/pendingBindAcks）。**binding/conn 的重赋值状态必须用持有者对象**（`export const conn = { ws, wsState, ... }`，各处改 `conn.ws`）——这是 ③④ 的核心难点。
- **smoke 测试**：`tests/sidepanel-smoke.test.mjs` 有对 `background` 源码字符串的断言。代码搬走后改用已定义的 `backgroundModules`（= background + 递归读 src/bg/**/*.js）。每步跑一次 smoke，命中失败就把那条 `background,` 改成 `backgroundModules,`（超集，永远安全）。
- **auth 编排函数留 background**：loginWithBA/refreshAuth/logoutFromBA 回指 connection/binding/sidepanel，属编排层，最后随 router 处理。
- **authedUser 属 conn 状态**（在 connect/disconnect 读写），随 ④ 进持有者，不是 auth。

## 验证命令

```bash
cd "c:/work/blade agent/blade-agent"
# 全量模块测试
for t in bg-util bg-cdp bg-auth bg-connection bg-indicators bg-geometry bg-observe \
         bg-actions-navigate bg-actions-cursor bg-actions-text bg-actions-scroll bg-actions-click; do
  node browser-extension/tests/$t.test.mjs | tail -1
done
node browser-extension/tests/sidepanel-smoke.test.mjs && echo "smoke OK"
node browser-extension/tests/bot-overlay-stage2.test.mjs >/dev/null 2>&1 && echo "bot-overlay OK"
cd browser-extension && node_modules/.bin/tsc --noEmit && echo "tsc OK"
```
注意：`pnpm typecheck` 因环境 deps 检查报错，直接调 `node_modules/.bin/tsc --noEmit`。build 只打包 sidepanel、不处理 background.js（裸文件发布），对本重构无意义。

## Git / PR 约定

- 本项目约定：**git 写操作需用户明确指示**。本会话是用户逐步说"提交/继续"推进的；新会话同样，别自动 push。
- commit 信息：英文前缀 + 中文正文，无 Claude 署名。范式见已有 commit。
- **重构走单个 PR**（用户已定），靠小步 commit 保证 review 粒度；风险的 binding/conn 持有者各自独立 commit，方便重点审。功能（需求 1-9）之后各自独立 PR。
- 目标分支 pet-v2；pet-v2 整体进 main 时带走本分支改动。

## 参考

- 方案与执行修正：`background-refactor-plan.md`（含"执行进度与对原方案的修正"一节）。
- 缺陷全集与设计：`requirements.md` / `design.md` / `tasks.md`（需求 1-9 是重构后的功能工作）。
