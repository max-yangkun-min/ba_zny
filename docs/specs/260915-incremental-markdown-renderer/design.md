# 技术设计

## 架构概览

```mermaid
graph TD
    subgraph "packages/agent-react（新增，共享核心）"
        Parse["parse.ts<br/>mdast-util-from-markdown + micromark GFM 扩展"]
        Incremental["incremental.ts<br/>增量解析缓存（冻结前缀 + 只重解析尾部）"]
        Heal["heal-incomplete.ts<br/>未闭合语法降级（等价 remend）"]
        Render["render.tsx<br/>mdast 节点类型 → React 元素"]
        Sanitize["sanitize.ts<br/>标签/属性白名单 + 协议黑名单"]
        Core["MarkdownRenderer（新组件）<br/>组合以上四者，暴露扩展点"]
        Parse --> Incremental
        Incremental --> Render
        Heal --> Incremental
        Sanitize --> Render
        Render --> Core
    end

    subgraph "packages/agent-react 消费方"
        SdkMD["components/MarkdownContent.tsx<br/>（改造：内部换成 Core，功能范围不变）"]
    end

    subgraph "apps/web 消费方"
        WebMD["agent/components/markdown/MarkdownContent.tsx<br/>（改造：内部换成 Core + 自己的扩展配置）"]
    end

    Core --> SdkMD
    Core --> WebMD
    SdkMD -->|"@blade-hq/agent-react 导出"| WebMD
```

核心解析/渲染引擎只实现一次，放进 `packages/agent-react/src/components/markdown/`（新增目录），对外只导出一个组件 `MarkdownRenderer` 和它的扩展点类型。两处现有的 `MarkdownContent.tsx` 保持各自的对外接口不变，内部实现从"包一层 `<Streamdown>`"换成"包一层 `<MarkdownRenderer>`"，各自的既有能力（自定义标签、mermaid、会话图片路径、代码块外壳组件）通过 `MarkdownRenderer` 的扩展点接入，不重复实现解析/渲染主链路。

这是 `CLAUDE.md` "新增的共享能力先做进 SDK 再让内置 Web 用" 这条原则的直接应用——避免重演 #1597 那种"两份平行实现各自演进出 bug"的问题。

## 核心算法：增量解析

参考已经验证过的两个真实实现：`vercel/streamdown` PR #608（刚合并，未发版）和 DeepSeek Harness 的 `IncrementalMarkdownParser`。两者的核心思路一致，采用 streamdown PR #608 的版本（更简单，只做块级分割，不需要额外的"冻结代数"概念）：

```ts
interface ParseCache {
  blocks: string[]   // 当前已知的块，按源码顺序
  input: string       // 上一次的完整输入（用于比较是不是纯追加）
  verifiedCount: number   // 已确认不会再变的块数
  verifiedLength: number  // 对应的字符偏移
}
```

- **块边界判定**：CommonMark 的块级语法是逐行判定的，一个块只有在"以空行结尾，且后面至少还有两个块"时才能确定不会再被后续内容改写（例如孤立的 `#` 是标题、会结束上一段；`#x` 不是标题、会延续上一段；`2` 是段落，`2.` 是列表项——这些歧义只有看到后续内容才能消解）。取"倒数第三个块"及之前的块作为安全冻结区（对齐 streamdown PR #608 的 `countStableBlocks` 逻辑），因为最后一个块必然是当前解析前沿，倒数第二个块是安全边际。
- **只解析尾部**：新一轮解析时，如果新输入是旧输入的前缀延伸（`input.startsWith(previous.input)`），用 `mdast-util-from-markdown` 只解析 `input.slice(verifiedLength)` 这一段，把结果拼在冻结的块列表后面。
- **退化场景直接回退**：检测到文档使用了链接引用定义（`[label]: url`）时不复用缓存——因为增量解析只看到尾部文本，看不到更早的块里定义的链接引用，可能导致结果和整篇重新解析不一致（这也是 streamdown PR #608 自己代码里的已知限制，照抄这个保守判断，不去解决它）。非前缀延伸的输入（内容变短、整段替换）一律回退成整篇重新解析。
- **渲染层缓存**：冻结的块除了字符串复用，对应的 React 元素也要缓存（用块在源文本里的偏移量或者块内容本身的哈希做 key），跨越"冻结边界"时是 reconcile 而不是重新 mount——避免 React 在块从"不稳定"变"稳定"的那一帧发生不必要的重渲染或者动画重播（DeepSeek 笔记里踩过的"任务列表动画重播"就是这个问题，这次直接在缓存设计里规避，不留给渲染层事后修）。

## 未闭合 Markdown 的降级处理

这一层的设计经过三轮迭代，最终版本跟最初的方案不同，记录一下取舍过程（后面两个方案都被验证过、被否决，不是没想到）：

1. **方案一（转义成字面量，闭合了再翻转）**：未闭合标记降级成字面量文本，闭合符到达后再一次性渲染成对应标签。被否决——已经展示的内容会发生格式跳变，观感突兀。
2. **方案二（乐观应用格式，对齐 streamdown 自带的 `remend`）**：未闭合标记直接当成已闭合处理。被否决——CommonMark 的强调标记配对判定本质上依赖后续内容，乐观应用之后如果被后续内容证伪，已经展示的格式还要回退，同样违反"已展示内容不能再变"。
3. **方案三（最终采用，参考 streaming-markdown / copse-dev 的思路）**：未闭合的自配对标记（`**`/`__`/`~~`/`*`/`_`/反引号 run）立即在末尾补上对应闭合符，按最终标签形态渲染（比如直接是 `<strong>`），只在对应节点上打一个纯样式的 `pending` 标记（渲染成 `data-markdown-pending="true"`，只影响透明度）；真正的闭合符到达后，这段"补的"就不再需要，`pending` 标记自然消失，但 DOM 节点全程没有被替换过（用同一份对象引用做渲染缓存 key，React fiber 在 props 引用相同时会跳过重渲染子树，天然不会重新 mount）。`[`/`![` 不参与这套"补闭合符"机制——它们没有对应的 `(url)` 时本来就不会生成真正的链接/图片节点，继续用"截断，等确定了再展示"处理；如果 `]` 已经出现、后面紧跟的 `(url` 还没写完，同样整体截断到 `[` 之前，避免 GFM 的裸 URL 自动识别把这段未完成的 URL 提前渲染成一个临时可点击链接、`)` 到达后又被替换成正式链接（这也是一种"已展示内容跳变"）。

围栏代码块未闭合是 CommonMark 语法本身就支持的场景——一个没有遇到收尾 ``` 的围栏代码块，语法上就是"一直开到文档末尾"，`mdast-util-from-markdown` 天然会把已到达的内容当作代码块内容返回，不需要额外处理。

补的闭合符只影响"这一帧怎么渲染"，不参与增量解析缓存的持久化——每一帧都对原始（未处理）文本重新算一次"要不要补、补多少"，不会因为补的字符串长度变化导致后续切片位置的偏移量累积错位。

GFM 表格分隔行未写完之前，无法确定这段内容最终是不是表格（分隔行没到，只能解析成普通段落原样吐出竖线文字）——用同样的"憋到确定了再展示"思路处理：尾部段落一旦形似"正在长成表格"，先用一个空占位替换掉，等它确定变成真正的表格或者冻结成普通段落，再正常显示，避免先闪一段竖线文字再突然跳变成表格。

## 渲染层：mdast 节点类型 → React

一个函数按 mdast 节点的 `type` 做 switch，覆盖 GFM 场景下会出现的节点类型（段落、标题、列表/列表项/任务列表、表格、代码块、行内代码、加粗/斜体/删除线、链接、图片、脚注引用/定义、水平线、原始 HTML 块/行内 HTML、换行）。每类节点的 DOM 结构对齐现有 `streamdown` 渲染出来的结构（表格用 `text-align` 内联样式做对齐、紧凑列表的段落拆包、任务列表的 class 和复选框间距），因为 `CardCodeBlock`/`CodeBlockPre` 这些下游自定义组件是按现有 DOM 结构（`<pre><code class="language-xxx">`）取值的，不能变。

**扩展点**（对外暴露的 `MarkdownRenderer` props，形态上对齐现有两个 `MarkdownContent.tsx` 已经在用的概念，降低迁移改动量）：

- `components`：按节点类型或者自定义标签名覆盖渲染函数，替代 streamdown 的 `components` prop。
- `allowedTags`：自定义标签的白名单声明（标签名 + 允许的属性列表），供原始 HTML 节点在 sanitize 阶段查表放行。
- `rawHtmlPlugins`：可选的原始 HTML 后处理钩子，承接 apps/web 版目前用 `rehypePlugins` 做的"kebab-case → camelCase 双写"这类需求，不再依赖 rehype 插件形态，改成直接的函数钩子。
- `linkSafety` / `sessionId`：原样保留，语义不变。

原始 HTML（`<system-reminder>`、`<blade-citation-ref>` 这类自定义标签）在 mdast 里落在 `html` 类型节点，只有原始文本，没有解析出标签名/属性——渲染层在遇到 `html` 节点时，用一个轻量的开始/结束标签正则（对齐 streamdown 现有 `openingTagPattern`/`getOpenTagPattern`/`getCloseTagPattern` 这套已经验证过的逻辑，直接复用其思路）识别标签名和内部内容，查 `allowedTags` 决定是否用对应的自定义组件渲染，不在白名单里的标签一律当纯文本转义输出（防止未声明的自定义标签变成任意 HTML 注入口子）。

## 安全设计

对齐需求 4，sanitize 逻辑分两层，两层都要过：

1. **标签/属性白名单**：只有 `allowedTags` 里声明的标签名和对应属性才会被当作"结构化标签"处理，其余原始 HTML 一律转义成文本。这一层解决"允许哪些自定义标签"。
2. **协议黑名单（不受第 1 层白名单影响）**：链接 `href`、图片 `src` 在渲染前统一检查协议，`javascript:`（含大小写变体、含空白字符干扰的变体）一律拒绝渲染成可交互元素，改成纯文本或者去掉该属性——这一步在所有节点类型的链接/图片渲染路径上统一收口成一个函数调用，不分散在各处判断，避免以后新增节点类型时漏掉。

新增单测覆盖：`<script>` 注入、`onerror` 等事件属性、`javascript:` 协议、自定义标签边界情况（未声明标签、标签内嵌套特殊字符）——直接迁移现有 SDK 版 `tests/markdown-content.test.tsx` 里的用例到新渲染器，行为必须一致。

## 包结构与改造范围

```
web/packages/agent-react/src/components/markdown/     # 新增
├── parse.ts              # mdast-util-from-markdown 封装
├── incremental.ts         # ParseCache / 增量解析
├── heal-incomplete.ts      # 未闭合语法降级
├── render.tsx             # mdast → React
├── sanitize.ts            # 标签白名单 + 协议黑名单
├── types.ts               # 扩展点类型定义
└── index.ts               # 导出 MarkdownRenderer
```

- `web/packages/agent-react/src/components/MarkdownContent.tsx`：内部 `<Streamdown>` 换成 `<MarkdownRenderer>`，`components.pre`/`components.a` 这些既有覆盖原样迁移过去，行为对照需求 3 的验收标准。
- `web/apps/web/src/agent/components/markdown/MarkdownContent.tsx`：从 `@blade-hq/agent-react` 引入 `MarkdownRenderer`，把现有的 `allowedTags`、自定义标签渲染组件、`plugins.mermaid`、`components.code`/`components.pre` 迁移成 `MarkdownRenderer` 的扩展点配置；`normalizeAdjacentUrlFormatting`/`collapseInlineToolCalls`/`injectCitationRefs`/`resolveSessionImageMarkdown` 这些文本预处理和会话图片路径改写函数不动，继续在喂给 `MarkdownRenderer` 之前调用。
- 依赖变化：`web/apps/web/package.json` 移除 `streamdown`/`@streamdown/cjk`/`@streamdown/math`；`web/packages/agent-react/package.json` 新增 `mdast-util-from-markdown`、`micromark-extension-gfm`（或等价的按需扩展包）、移除 `streamdown` 依赖（如果之前有）。

## 测试策略

1. **DOM 快照 fixture**（对齐需求 6.1）：替换前，先用现有 `streamdown` 对一组覆盖表格/任务列表/脚注/嵌套列表/代码块/自定义标签/未闭合语法的 Markdown 用例录制 DOM 快照（用规范化空白的序列化方式），作为"迁移前基线"存进 `tests/fixtures/markdown-dom/`。新渲染器接入后跑同一组用例，DOM 必须和快照一致；不一致的一律视为需要人工确认的行为变化再决定改快照还是改实现，不能因为"重构"就顺手改掉快照。
2. **增量等价性质测试**（对齐需求 6.2）：对一批种子文档（覆盖真实 AI 回复常见结构），按 1/3/7/16 等不同字节数切片模拟流式追加，每个前缀位置都要满足"增量渲染路径产出的 DOM == 对该前缀整篇重新解析产出的 DOM"。
3. **安全测试**：迁移现有 `tests/markdown-content.test.tsx` 和 `MarkdownContent.links.test.tsx` 里的用例，保持全部通过。
4. **既有单测不动**：`MarkdownContent.test.ts`（三个文本预处理函数的单测）不在本次改动范围，保持原样通过。
5. **性能回归证据**：仿照 streamdown PR #608 的 benchmark 方式，跑一次"长文档基础上继续流式追加"的场景，记录新旧实现的耗时对比，作为 PR 描述里的性能证据（对齐仓库要求"涉及热路径的改动应提供有针对性的性能证据"）。

## 迁移与回滚策略

- 不加运行时配置开关做灰度——这是纯前端渲染层的替换，靠上面的 DOM 快照 + 增量等价性质测试在合并前把行为锁定住，而不是靠线上开关切流分摊风险。
- 按包拆两个 PR：① `packages/agent-react` 落地新渲染器 + SDK 版 `MarkdownContent.tsx` 切过去（改动范围小，consumer 少，作为验证新渲染器本身是否可靠的第一步）；② `apps/web` 版 `MarkdownContent.tsx` 切过去（改动范围大，consumer 多达 20+ 个文件，在 ① 验证过基础引擎没问题后再做，降低两边同时出问题时的排查难度）。
- 回滚手段：两个 PR 各自都是独立可 revert 的单次改动（`streamdown` 依赖在对应 PR 里才移除），出问题可以直接 revert 对应 PR，不需要额外的开关。

## 已知限制（对齐 DeepSeek 笔记披露的同类限制，本次不解决）

- 引用式链接 `[text][label]` 或脚注引用，如果它的定义（`[label]: url` / `[^label]: ...`）和引用点跨越了"冻结边界"（引用点已经冻结、定义还没到达，或者反过来），流式过程中会短暂显示成字面量文本，等到内容全部到达、发生一次完整重新解析（比如 `chat:end` 之后的最终整理）时会恢复正常。这不是本次要解决的目标，跟 DeepSeek 和 streamdown 的实现都是同一个已知取舍。
