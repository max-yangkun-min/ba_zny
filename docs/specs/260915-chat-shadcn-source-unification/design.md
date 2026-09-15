# 聊天 shadcn 组件来源统一

对应 issue #2734，是 #2724（共享聊天状态与判定）执行顺序里的第 1 项。

## 现状

agent 树里有两类与宿主重复的实现：

1. **组件副本**：`agent/components/ui/{dialog,collapsible}.tsx` 与 `apps/web/src/components/ui/` 下的同名文件**逐字节相同**——按 md5 核对，差集只有 `cn` 的 import 路径（`../../lib/utils` 与 `@/lib/utils`）和一段解释为何复制的注释。
2. **工具副本**：`agent/lib/utils.ts` 里又一份 `cn`（`twMerge(clsx(...))`，与 `@/lib/utils` 的同名函数一致），外加一份 `copyToClipboard`（与 `agent-react/src/lib/utils.ts` 的同名函数同签名、同降级语义，注释要求两边保持同步）。

复制的原因写在注释里：`agent/` 这棵树同时被 `apps/web` 和 `browser-extension` 编译，扩展的 `#blade-agent-ui` 别名只映射 `src/agent/`，反向 import `@/components/*` 在扩展里解析不到。这条约束散落在多份 spec 里（260812、260814、260826、260827、260901、260911）。

维护成本很实在：改一处要记得改两遍，而漏掉的那一遍不报错。

## 决定

`@/components/ui` 与 `@/lib/utils` 是唯一实现（`components.json` 的 `aliases.ui` 就指前者），删掉 agent 树里的副本，并**把让副本存在的那个前提去掉**：

1. `browser-extension` 补 `@` → `web/apps/web/src` 别名（`vite.config.ts` 与 `tsconfig.json` 两处）。扩展与 apps/web 同为第一方消费者，既有注释里"直接别名到该源码树"的取向不变，只是覆盖面从 `src/agent` 扩到 `src`。
2. `agent/style.css` 补 `@source "../components/ui"`。**别名只解决模块解析，类名生成是另一条链路**：扩展的 Tailwind 只扫描显式声明的位置，漏了不报错，只是 dialog 的动效/阴影类不生成、弹层变成瞬时。
3. 组件引用改成 `@/components/ui/{dialog,collapsible}`；`agent/lib/utils.ts` 整份删除，53 个文件的 `cn` 改为从 `@/lib/utils` 取。
4. `copyToClipboard` 的落点是 `apps/web/src/lib/utils.ts`。不选"直接用 `agent-react` 导出的版本"：`agent-react` 的 `index.ts` 和 `public-api.md` 都没有转出这个工具，走 SDK 就等于新增公开 API，超出本 issue 范围。两份实现的"保持同步"注释同步改指新位置。
5. `agent/index.ts` 的 `export { cn, copyToClipboard }` 改指 `@/lib/utils`：`@/agent` 与 `#blade-agent-ui` 上有真实消费者（`ApiKeysPanel`、`AppCrashBoundary`、`PhaseProgressPanel` 等 7 处，扩展侧同样），出口保留、实现换源。
6. `collapsible.tsx` 里"这层刻意保持零样式、别加默认动效"的实现约束搬进 `@/components/ui/collapsible.tsx`——它是约束实现的知识，不是复制品的理由。正式版确实没有默认动效，不需要为它开例外。
7. 单测 `agent/lib/utils.test.ts` 移到 `src/lib/utils.test.ts`，并加进 `web/package.json` 的 test 清单：它原先**不在清单里**，CI 从来没跑过这两条降级分支。

## 边界变化与代价

- **agent 树可以 import `@/…` 了。** 原先"agent 子树只依赖自身"的约束作废；新的约束是"只依赖别名覆盖得到的路径"，`ConnectButton.tsx`、`connector-actions.tsx`、`App.tsx`、`coverage-scan` 的说明按此更新。代价是 agent 树新引入的 `@/` 依赖也会被打进扩展，换来的是组件与工具的唯一来源。
- **扩展 CSS 变大。** 162.4 KB → 176.9 KB，新增 117 个类名、丢失 0 个（类名集合纯增量），多出来的是 `components/ui` 里其余组件的样式。未改为只扫两个文件：下次从 `@/components/ui` 取第三个组件时又会静默丢类名，不值得省这十几 KB。第二轮改动只换了 `cn` 的来源，扩展 CSS 与上一轮 **sha256 相同**。
- `grep -rn "components/ui" apps/web/src/agent` 仍会命中 `agent/style.css` 的 `@source "../components/ui"`——那是扫描路径，不是副本。

## 非目标

- 不动 `packages/agent-react` 的实现（发布包，不依赖 `@/`；只改了一句交叉引用注释）；
- 不做视觉重构：组件内容逐字节未改，只是换了个来源；
- 不做 #2724 其余子任务（共享 schema、canonical reducer、materializer 收敛）。

## 验证

- `pnpm --filter @blade/browser-extension typecheck` 与 `build`：通过；扩展生产 CSS 与改动前 A/B 类名丢失 0、新增 117；
- `pnpm typecheck`（含 browser-extension）、`pnpm --filter @agent/web build`：通过；
- `pnpm test`：24 个文件 / 124 条用例通过（比改动前多 1 文件 2 用例，即移进清单的 `src/lib/utils.test.ts`）；
- 一次性 jsdom smoke：从 `@/components/ui` 渲染 dialog 与 collapsible，`[data-slot=dialog-content]`、overlay、collapsible 内容均正常（脚本已删除）；
- `browser-extension/tests/*.test.mjs`、`pnpm lint`（6 条 warning 均为改动前既有）、`pnpm dist:check`：通过；
- 退出条件核对：`find apps/web/src/agent -name utils.ts` 为空；`agent/` 下除 `style.css` 的 `@source` 外无 `components/ui` 命中。

## 未覆盖

- 没有跑真实浏览器里的聊天界面走查（本地无后端与会话数据）：视觉不变由"组件源码逐字节相同 + 类名集合纯增量"推出；
- 扩展 sidepanel 的运行时走查未做，只到生产构建与静态约束测试。
