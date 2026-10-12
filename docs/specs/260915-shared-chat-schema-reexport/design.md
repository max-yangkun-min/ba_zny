> 会话模板机制及旧字段已退出；本文相关描述仅为历史设计，当前身份与升级方案见 [退出设计](../261012-remove-session-template-fields/design.md)。

# 共享聊天 schema 转出

对应 issue #2726，是 #2724（共享聊天状态与判定）执行顺序里的第 2 项，承接 #2336 第一步。

## 现状

`web/apps/web/src/agent/schemas/` 里有六个文件与 `@blade-hq/agent-client` 的同名模块各自维护一份定义（main `b281d4e27` 逐行核对）：

| Web 文件 | 与 client 的差异 | 处理 |
| --- | --- | --- |
| `event.ts` | 零差异 | 整文件转出 |
| `task.ts` | 零差异 | 整文件转出 |
| `message.ts` | 4 行：`ContextProjectionData` 的 import 路径 + 一句注释措辞 | 整文件转出 |
| `projection.ts` | 13 行：`delivery_id` / `post_chat_followup` 的位置与注释、`context_action` / `sources` 的 import 路径。字段集合相同 | 整文件转出 |
| `session.ts` | 32 行：client 多 `ReplaySpeed`、`DEFAULT_REPLAY_SPEED`、`ReplayPreview`、`ba_version`、`sandbox_version` | 整文件转出 |
| `background.ts` | 11 行：Web 多 `TERMINAL_BACKGROUND_STATUSES`、`isTerminalBackgroundStatus` | 类型转出，helper 留下 |

这六组差异里没有一处是两条不同的 wire 语义——全是一份定义的两个副本长出了不一致的注释和顺序。真正的代价是同一处协议改动要在两个包各改一遍，漏掉的那遍不报错。

## 决定

1. **`agent-client` 入口补齐 17 个此前未转出的声明。** 不补齐就没法"只做转出"：`schemas/event.ts` 的 9 个流式事件类型、`schemas/projection.ts` 的 `ToolCallProjection` / `PendingQuestionRef` / `RunTiming`、`schemas/session.ts` 的 `PrimarySkillStageSpec` / `PrimarySkillStepSpec` / `SkillEditorTemplateId` / `SessionSearchMatch`、以及 `schemas/message.ts` 的 `inferToolStatus`。这些定义一直在 client 包里，只是没出现在公共面上。
2. **六个文件改为 `export type { … } from "@blade-hq/agent-client"`**，运行时常量走 `export { … }`。`@/agent/schemas/*` 这个路径保留为薄转出层，33 个消费者一行不改。
3. **Web 专属 helper 留在 Web。** `TERMINAL_BACKGROUND_STATUSES` 与 `isTerminalBackgroundStatus` 在 client 没有等价物（`BackgroundTask` 的终态判定只被 Web 后台任务面板用），保留在原文件。`inferToolStatus` client 有等价实现，因此一并转出，Web 不再留第二份。
4. **以 client 为准。** client 版本是 Web 版本的超集，`tsc` 零报错，没有需要按 client 字段收窄去修的消费者，也没有出现"Web 侧重新声明"的情况。

## 公共面代价

`agent-client` 公开声明 223 → 240，`agent-react` 324 → 341（它整体 `export *` 上游）。两份 `public-api.md` 已重新生成，README 的公开类型索引补了对应条目：新增一条"流式 wire 事件（自定义渲染用）"，`ToolCallProjection` / `PendingQuestionRef` / `RunTiming` / `inferToolStatus` 并入消息与投影协议，四个 session 类型并入会话资源。

这是 SDK 公共面的净增，不涉及行为变更。

## 边界

- **wire 语义不变**：转出的类型与删掉的 Web 定义逐字段一致，或更宽（`session` 多出 `ba_version` / `sandbox_version` / `ReplaySpeed` / `ReplayPreview`，都是可选字段）。`SessionInfo` 的 arktype 校验随之更宽，但 Web 没有任何 `SessionInfo(payload)` 调用点。
- **不改后端**，不动 `packages/agent-client/src/schemas/*` 里的定义本身。
- 保留：转出语句 + Web 专属 helper。不得同时存在"转出 + 本地同名定义"（验收条件 I1）。

## 非目标

- 不动 `agent/schemas/` 下 Web 专属的 `gis`、`knowledge-base`、`partner-skill`、`published-apps`、`scheduled-task`、`skill`、`studio`；
- 不动 `agent/types/solution.ts`（它在 `schemas/` 之外，与 client 的 `Solution` 只差一个从未被读取的 `discoverable?`），本次不扩大战线；
- 不做 #2724 其余子任务：判定下沉（#2728）、materializer 收敛（#2727）、`chat-store` 与 `agent-client` 的 `Session` 运行时合并。

## 验证

- `pnpm -r typecheck`（含 `apps/web`、`agent-client`、`agent-react`、`browser-extension`）：通过，零报错 —— 即"client 版字段更严/更宽导致消费者报错"这一项实际为空；
- `pnpm test`（client + react + app-preview + Web 清单）：24 文件 / 124 用例通过；
- `apps/web` 全量 vitest（159 文件 / 1094 用例）：1085 通过、9 失败，失败集合与改动前 `git stash` 基线**逐条相同**（`event-bridge.test.ts`、`context-rendering.test.tsx`、`KnowledgeBasesPage.test.tsx`、`chat-route-bridge-*.test.tsx`、`post-chat-followup-block.test.tsx`），属既有失败；
- `pnpm --filter browser-extension build`（I7）：通过；
- `pnpm api:check`：两份公共面报告与 README 覆盖率校验通过；
- `pnpm lint`、`pnpm lint:compat`、`pnpm -F @blade-hq/agent-client gen:types` + `git diff --exit-code`：通过；
- `pnpm --filter @agent/web build` + `pnpm dist:check`：通过，首屏依赖门禁"闭包内重库：无"；
- 退出条件核对：`grep -c "^export interface\|^export type [A-Z].* = {"` 在六个文件上均为 0。

## 未覆盖

- 没有在真实浏览器里走查会话/回放/后台任务面板（本地无后端与会话数据）：视觉与交互不变由"六个文件的类型逐字段一致或更宽"推出，运行时只剩 `Task` / `TaskStatus` / `SessionInfo` / `SessionStatus` / `DEFAULT_REPLAY_SPEED` / `inferToolStatus` 六个值的来源换到了同一份实现；
- 上述 9 条既有失败本次未修，属 #2724 之外。
