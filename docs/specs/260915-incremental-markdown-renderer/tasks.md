# 实施计划

## 阶段一：录制迁移前基线（先做，不依赖后面任何任务）

- [x] 1. 用现有 `streamdown` 渲染一组覆盖表格、任务列表、脚注、嵌套列表、代码块（含语言标注）、`system-reminder`/`blade-malformed-tool-call`/`blade-citation-ref` 自定义标签、未闭合语法（未闭合加粗/链接/围栏代码块）的 Markdown 用例，录制规范化后的 DOM 快照，存进 `web/packages/agent-react/tests/fixtures/markdown-dom/`
  - 用例既要覆盖 apps/web 独有能力（自定义标签、mermaid），也要覆盖 SDK 版的精简范围（不含前者）
  - 快照录制脚本本身要能重跑（下次真的要改渲染行为时，先确认是"预期变化"再重新录制，不能把这次的验证脚本删掉）
  - _需求：6.1_

## 阶段二：SDK 核心引擎（`packages/agent-react`）

- [x] 2. 新增 `web/packages/agent-react/src/components/markdown/parse.ts`：封装 `mdast-util-from-markdown` + GFM 相关 micromark 扩展，暴露"给定 markdown 字符串返回 mdast 根节点"的纯函数
  - _需求：1.4_

- [x] 3. 新增 `web/packages/agent-react/src/components/markdown/incremental.ts`：实现 `ParseCache` / 增量解析（冻结前缀判定、只解析尾部、检测链接引用定义时回退整篇解析、非前缀延伸输入回退整篇解析）
  - _需求：1.1, 1.2, 1.3, 1.4_

- [x] 4. 新增 `web/packages/agent-react/src/components/markdown/heal-incomplete.ts`：未闭合行内标记（加粗/斜体/行内代码）自动补闭合符并按最终标签渲染、打 `pending` 展示态标记（最终采用方案，见 design.md 迭代记录）；`[`/`![` 未闭合或紧跟未写完的 `(url` 时整体截断到确定为止；确认围栏代码块未闭合场景不需要额外处理，只需增量解析的块边界判定正确识别
  - _需求：2.1, 2.2, 2.3_

- [x] 5. 新增 `web/packages/agent-react/src/components/markdown/sanitize.ts`：标签/属性白名单（`allowedTags` 查表）+ 协议黑名单（`javascript:` 等危险协议，链接/图片统一收口成一个函数）
  - _需求：4.1, 4.2, 4.4_

- [x] 6. 新增 `web/packages/agent-react/src/components/markdown/render.tsx`：mdast 节点类型 → React 元素的 switch，覆盖设计文档列出的全部节点类型；原始 HTML 节点按 `allowedTags` 决定走自定义组件还是转义成文本；对齐现有 DOM 结构（`<pre><code class="language-xxx">`、表格对齐、任务列表 class）
  - 冻结块的 React 元素要缓存复用（按源码偏移/内容哈希做 key），跨冻结边界时是 reconcile 不是 remount
  - _需求：1.2, 3.3, 6.1_

- [x] 7. 新增 `web/packages/agent-react/src/components/markdown/types.ts` + `index.ts`：定义并导出 `MarkdownRenderer` 组件及 `components`/`allowedTags`/`rawHtmlPlugins`/`linkSafety`/`sessionId` 等扩展点类型
  - _需求：3.5, 3.6_

- [x] 8. 写增量等价性质测试：一批种子文档按 1/3/7/16 字节切片模拟流式追加，每个前缀位置增量渲染结果都要等于对该前缀整篇重新解析的结果
  - _需求：6.2_

- [x] 9. 写安全测试：迁移 `web/packages/agent-react/tests/markdown-content.test.tsx` 现有用例（`<script>` 注入、`onerror`、外链 `noopener`、自定义标签隐藏）到新渲染器，全部通过
  - _需求：4.1, 4.2, 4.3_

- [x] 10. 跑阶段一录制的 DOM 快照，确认新渲染器在覆盖 SDK 精简范围的那部分用例上和 streamdown 产出一致；有差异的逐条确认是否预期，更新对应快照或修渲染逻辑
  - _需求：6.1_

## 阶段三：SDK 版 `MarkdownContent.tsx` 切换 + 收尾（独立 PR ①）

- [x] 11. `web/packages/agent-react/src/components/MarkdownContent.tsx` 内部改用 `MarkdownRenderer`，迁移现有 `components.pre`（`CodeBlockPre`）、`components.a`（`ExternalAnchor`）覆盖；`mode` 语义（跟随真实流式状态）保持不变
  - _需求：3.6_

- [x] 12. `web/packages/agent-react/package.json` 新增 `mdast-util-from-markdown` 等实际依赖，评估是否移除 `streamdown` 相关依赖（若 SDK 版之前直接依赖）
  - _需求：（架构收尾，无直接需求编号）_

- [x] 13. 跑 `pnpm typecheck` + agent-react 全量测试 + 阶段一快照对比；用 streamdown PR #608 同款的 benchmark 方式测一次"长文档基础上继续追加"场景，记录新旧耗时对比作为 PR 性能证据
  - _需求：1.1, 1.2, 1.3_

- [x] 14. 提交 PR ①：只含 `packages/agent-react` 的改动，PR 描述里贴 DOM 快照对比结论、增量等价测试结果、性能对比数据

## 阶段四：apps/web 版 `MarkdownContent.tsx` 切换（独立 PR ②，在 PR ① 合并后开始）

- [x] 15. `web/apps/web/src/agent/components/markdown/MarkdownContent.tsx` 改为从 `@blade-hq/agent-react` 引入 `MarkdownRenderer`；把现有 `allowedTags`（三个自定义标签）、`components`（`CardCodeBlock`/`CodeBlockPre`/自定义标签渲染组件）、`codeBlockOverrides`（mermaid）迁移成 `MarkdownRenderer` 的扩展点配置
  - `normalizeAdjacentUrlFormatting`/`collapseInlineToolCalls`/`injectCitationRefs`/`resolveSessionImageMarkdown` 保持不动，继续在喂给 `MarkdownRenderer` 之前调用
  - `mode` 语义保持原样不动，本次不改
  - _需求：3.1, 3.2, 3.3, 3.4_

- [x] 16.（不做）`web/apps/web/package.json` 的 `streamdown`/`@streamdown/cjk`/`@streamdown/math` 三个依赖**不能移除**——`reasoning.tsx`（两份）、`MarkdownPreview.tsx` 还在直接用真实 `<Streamdown>`，这几个组件不在本次迁移范围内，移除依赖会直接破坏构建。

- [x] 17. 跑现有 `MarkdownContent.test.ts`（确认三个纯函数单测不受影响）、`MarkdownContent.links.test.tsx`（外链行为）、`AssistantTurnBlock.test.tsx` 及其它引用 `MarkdownContent` 的既有测试（`UserMessageBubble`、`AskUserQuestionBlock`、`LiteMessageList`、`DeveloperMessageList`、ship-attack 相关组件等，见覆盖面自查列出的完整引用列表），确认全部通过
  - _需求：5.1, 5.2_

- [x] 18. 全仓库 `pnpm typecheck` + `apps/web` 全量测试套件通过（1089/1099，10 个既有基线失败与迁移前一致）；真实部署环境（Docker + 真实 LLM）多会话并发压测验证过端到端可用性
  - _需求：1.1, 1.2, 1.3, 6.1_

- [x] 19. 确认 `browser-extension` 能正常编译（它通过别名直接编译 `apps/web/src/agent/` 源码树），不需要额外改动其构建配置
  - _需求：（覆盖面自查要求，无直接需求编号）_

- [x] 20. 提交 PR ②：只含 `apps/web` 的改动
