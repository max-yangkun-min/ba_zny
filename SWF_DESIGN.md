# 软件工厂视觉规范（SWF_DESIGN）

本规范只约束**软件工厂**这一个产品面的视觉表现。目标是把它从当前的"多色彩 + 渐变 + 悬浮位移"改成一套克制的中性黑白体系，同时支持浅色 / 深色两种主题。

风格参照 Manus、Codex、OpenRouter。其中 Manus 的设计令牌是从它公开的 CSS bundle（`files.manuscdn.com/webapp/_next/static/chunks/*.css`）实测提取的，下文所有颜色数值都能追溯到实测值或由实测值按对比度调整而来，不是凭感觉取的。

---

## 0. 范围与边界

### 本规范覆盖

| 区域 | 主要文件 |
| --- | --- |
| 软件工厂首页 / 模板 / 项目列表 | `web/apps/web/src/components/studio/app-dev/**` |
| 项目工作台（对话 / 任务 / Git / 文件 / 发布） | `web/apps/web/src/pages/AgentBoardProjectPage.tsx` |
| 软件工厂左侧栏 | `web/apps/web/src/components/agent-board/FactoryWorkspaceSidebar.tsx` |
| 任务看板与待办 | `web/apps/web/src/components/agent-board/**` |
| 计划树 | `web/apps/web/src/pages/TaskTreePage.tsx` |
| 软件工厂移动端 | `web/apps/web/src/components/mobile/factory/**` |
| 工厂内复用的布局壳 | `web/apps/web/src/components/layout/{RightPanel,AgentBoardHeader,FilePreviewTab}.tsx` |

### 本规范明确不做

写在最前面，避免改的人越界：

1. **不改智能助手**。这里指首页与通用对话产品面：`/`、`/chat`、`/chat/:sessionId`、`/history`、`/solutions`，以及它们用的全局 token（浅色蓝 `223 100% 54%`、深色琥珀 `38 88% 60%`）和共享组件 `components/home/**`、`components/session/**`、`components/common/StatusBadge.tsx`。这些一行都不动。
2. **不改 Studio、技能编辑器、Solution 生成器、GIS、Ship Attack**。
3. **不改 `web/apps/web/src/components/ui/`**（shadcn 复制来的代码）。
4. **不改字号尺度**。`app.css` 里 `--text-xs: 0.875rem` 等上调过的一档是为非技术用户定的，保留。
5. **不改任何组件的 DOM 结构、交互逻辑、接口**。这是一次纯视觉改造，唯一允许的结构性改动是把散落的图标按钮换成统一组件。
6. **不引入新依赖**、不引入外部 CDN 字体或图标。
7. **不新增环境变量**、不加主题相关的后端配置。

---

## 1. 三条判据

改动拿不准时按这三条判：

**判据一：颜色只表达"层级"和"状态"，不表达"品味"。**
中性灰负责层级（哪个在前、哪个是背景），彩色只在表达成功 / 失败 / 警告时出现，且只出现在小面积（状态点、边框、图标、浅底标签）。

唯一的例外是蓝色（`--swf-link` / `--swf-link-text`），**只给链接和文本选中**——Manus 也只在这两处用它。它不是强调色，不做主按钮、不做选中态、不做徽标、不做分类色。除此之外整个软件工厂看不到第三个色相。

**判据二：分隔靠 1px 边框和背景层差，不靠阴影和位移。**
卡片默认无阴影。悬停不位移、不放大、不加大阴影，只换背景色或边框色。阴影只属于真正浮在页面之上的东西：下拉菜单、弹窗、Toast。

**判据三：主操作是唯一的深色实心块。**
浅色主题下主按钮是近黑底白字，深色主题下反过来是近白底黑字。一屏之内实心深色块最多一个。其余按钮一律是"透明底 + 1px 边框"或"纯文字"。

### 反面清单（当前代码里存在，必须清掉）

- 蓝色主色 `#2f6df6` / `#245ee4` / `#eaf1ff` / `#16233d`
- 渐变 `bg-gradient-to-br from-[#4385ff] to-[#1d5de0]`
- 彩色阴影 `shadow-[0_4px_12px_rgba(47,109,246,0.24)]`
- 悬停位移 `hover:-translate-y-0.5` / `hover:-translate-y-[3px]`
- 悬停放大阴影 `hover:shadow-md` / `hover:shadow-lg`
- 用装饰色区分同类元素（紫色头像底 `bg-violet-50`、蓝色徽标、彩色分类点）
- 斜条纹占位底 `bg-[repeating-linear-gradient(135deg,#f1f2f5,...)]`

---

## 2. 主题机制：作用域令牌

### 为什么不能直接改全局 token

主题目前是全局的：`ui-store.ts` 往 `<html>` 上写 `data-theme="light|dark"`，`app.css` 在 `:root` / `[data-theme="dark"]` 下定义 token。软件工厂和智能助手共用同一套变量，改全局必然影响智能助手。

所以软件工厂用**作用域令牌**：保留全局 `data-theme` 决定明暗，在软件工厂的根容器上再挂一个 `data-surface="factory"`，在这个作用域内把中性 token 重定义为黑白值。仓库里已有先例——`.studio` 就是这么覆盖 `--studio-primary` 的。

```
<html data-theme="dark">          ← 全局明暗，不动
  └─ <div data-surface="factory"> ← 软件工厂作用域，token 在此被覆盖
```

### 需要挂 `data-surface="factory"` 的根容器

只有这四处，挂在各自组件返回的**页面最外层** `<div>` 上（`TaskTreeView` 嵌在项目外壳内，会继承，不用单独挂）。

注意要挂在页面根节点，不是挂在中间的布局组件上——对话框往往是布局组件的兄弟节点，挂在布局里它们就取不到工厂令牌，打开时会退回智能助手配色。

| 文件 | 组件 | 当前根节点 |
| --- | --- | --- |
| `components/studio/app-dev/AppDevPage.tsx` | `AppDevPage`（页面最外层，不是 `SoftwareFactoryLayout`） | `<div className="h-screen overflow-hidden …">` |
| `pages/AgentBoardProjectPage.tsx` | `AgentBoardProjectPage` | `<div className="h-screen overflow-hidden bg-[hsl(var(--card))] …">` |
| `layouts/AppDevDraftLayout.tsx` | `AppDevDraftLayout` | `<div className="relative flex h-screen min-w-0 overflow-hidden …">` |
| `pages/TaskTreePage.tsx` | `TaskTreePage`（独立路由那个） | `ReactFlowProvider` 外面包一层 |

### ⚠️ Portal 陷阱

`components/ui/` 里的 Popover、DropdownMenu、Select、Tooltip **全部通过 Portal 渲染到 `document.body`**，`sonner` 的 Toaster 也在 body 下。它们不是软件工厂容器的后代节点，**拿不到 `data-surface="factory"`**。

这会安静地出错：主体变黑白了，一点开下拉菜单还是蓝色，而且没有任何报错。

因为不能改 `components/ui/`，按组件归属分两种处理：

**只服务软件工厂的组件**——直接在 Content 上写死：

```tsx
<DropdownMenuContent className="swf-surface min-w-36">
<PopoverContent align="end" className="swf-surface w-52 p-2">
```

判断归属时不要只看目录：`components/agent-board/` 下的 `AgentBoardPanel` 会通过 `AppDevBoardPanel` → `RightPanel` 嵌进普通聊天右侧面板，属于共用组件；同目录的 `ProjectMembers`、`FactoryWorkspaceSidebar` 只有工厂在用。加之前先 grep 一遍调用方。

**两个产品面共用的组件**（`AgentBoardPanel`、`FilePreviewTab`、`SidebarUserFooter` 等）——不能写死，否则智能助手也会变成工厂配色；也不该让每个调用方逐层传 prop。用 `useSurfaceScope()`（`components/layout/use-surface-scope.ts`）让组件自己往上找一次所在作用域：

```tsx
const [surfaceAnchorRef, surfaceScopeClass] = useSurfaceScope()

<div ref={surfaceAnchorRef}>
  <PopoverTrigger .../>
  <PopoverContent className={`... ${surfaceScopeClass}`}>...</PopoverContent>
</div>
```

它在工厂内返回 `"swf-surface"`，在智能助手内返回空串。组件返回 fragment 没有容器可挂 ref 时，包一层 `className="contents"` 的 div——`display: contents` 不产生布局盒。

它用的是 **callback ref 而不是 `useRef` + `useLayoutEffect`**，因为锚点可能在首次挂载之后才出现：`FilePreviewTab` 桌面端默认钉住文件树，走的是不带锚点的那个分支，用户取消钉住后锚点才渲染。effect 只在挂载时跑一次的话，那种情况下永远探测不到作用域，弹层安静地退回全局配色。

`.swf-surface` 与 `[data-surface="factory"]` 定义同一组变量（见下节 CSS）。

**已知不覆盖**：`main.tsx` 的全局 `<Toaster>` 是单例，工厂里弹的 toast 用全局令牌。这是有意保留的——toast 是跨产品面的全局通知，不跟随局部作用域。

**验收方式**：软件工厂内每一个弹层都要手动点开，在浅色和深色下各看一遍。这项不能只靠代码走查。

### ⚠️ 聊天视图是共用的

`/p/:id/chat` 用的 `ChatView`、`ChatInput`、消息气泡、工具调用渲染器全部来自 `src/agent/components/chat/`，**智能助手用的是同一份代码**。

所以：**禁止为了软件工厂去改 `src/agent/` 下的任何文件**。改一行，智能助手跟着变。

软件工厂对聊天视图的定制只有两个合法出口：

1. **作用域令牌**——`ChatView` 渲染在软件工厂容器内部，`--user-msg-bg`、`--foreground`、`--border` 这些会自动取到工厂的值。绝大多数改动靠这个就够了。
2. **`factoryChatClassNames()`**（`components/layout/factory-chat-layout.ts`）——已有机制，通过 `ChatViewClassNames` 往 `root`、`messageListContent`、`chatInputRoot` 等挂 class。需要工厂专属的间距或形状时改这里。

如果发现某个聊天内的元素写死了颜色（改不动），正确做法是把那个硬编码值换成 token（对两边都是改进），而不是加 `factory-` 前缀的特例分支。

同一条规则也适用于 `RightPanel`、`GlobalHeader`、`UnifiedSidebar`、`FilePreviewTab`——它们跨两个产品面共用，改动必须在智能助手下也验证一遍。

### 为什么覆盖变量就够了

`app.css` 的 `@theme inline` 块把 Tailwind 色板定义成了 `--color-background: hsl(var(--background))` 这种**运行时引用**，不是构建期常量。所以在作用域里重新定义 `--background`，`bg-background`、`text-foreground`、`border-border` 这些工具类会自动跟着变，不需要改任何组件的 class。

这也是为什么下面 §7 的改造重点是"删掉硬编码色"而不是"替换成新色"——只要组件用的是 token，令牌一上就自动生效了。

### 令牌分两层：全局默认 + 工厂覆盖

`--swf-*` 这组令牌**必须在全局 `:root` / `[data-theme="dark"]` 里也有一份默认值**，工厂作用域只覆盖其中的中性项。

原因是有些组件会在工厂作用域之外被复用——例如 app-dev 看板（`AgentBoardPanel`）会通过 `RightPanel` 的 `showAppDevBoard` 嵌进普通聊天的右侧面板，那条路径上没有 `data-surface`。CSS 变量没定义时，`hsl(var(--swf-success))` 整条声明失效：背景变透明、文字回退到继承色，"已完成"和"待确认"两个标签看起来完全一样，而且不报错。

语义色（success / warning / danger 及其 soft、on-* 变体）两层用同一组值——它们只跟语义走，不跟产品面的中性色走。需要工厂覆盖的只有 `--swf-border-strong`、`--swf-surface-active`、`--swf-disabled-foreground`、`--swf-primary-hover` 和两档阴影。

### 令牌定义在哪

完整定义在 `web/apps/web/src/app.css` 末尾的两段作用域规则里：

| 段落 | 作用 |
| --- | --- |
| `[data-surface="factory"], .swf-surface` | 浅色下的工厂令牌 |
| `[data-theme="dark"] [data-surface="factory"], …` | 深色下的工厂令牌 |
| `:root` / `[data-theme="dark"]` 里的 `--swf-*` 块 | 全局默认值，供工厂作用域外的共用组件用（见上一节） |

**这份文档里不再抄一份 CSS。** 之前抄过一份，改完 `app.css` 之后两边就对不上了——规范上写的值和实际生效的值不同，比没有规范更糟。下面的速查表只讲语义和用法，**具体数值一律以 `app.css` 为准**。


### 颜色速查表

| 用途 | 浅色 | 深色 | Tailwind 写法 |
| --- | --- | --- | --- |
| 侧栏底 | `#f0f0f0` | `#1f1f1f` | `bg-sidebar-bg` |
| 页面底 | `#f8f8f7` | `#1a1a1a` | `bg-background` |
| 卡片 | `#fafafa` | `#1c1c1c` | `bg-card` |
| 浮层（菜单 / 弹窗） | `#ffffff` | `#242424` | `bg-popover` |
| 只读 / 代码 / 占位 | `#f0f0ef` | `#1c1c1c` | `bg-muted` |
| 正文 | `#34322d` | `#dadada` | `text-foreground` |
| 次要文字 | `#5e5e5b` | `#acacac` | `text-secondary-foreground` |
| 三级文字 / 图标 | `#6b6a66` | `#8a8a8a` | `text-muted-foreground` |
| 禁用文字 | `#b9b9b7` | `#5f5f5f` | `text-[hsl(var(--swf-disabled-foreground))]` |
| 常规边框 | 黑 6% | 白 6% | `border-[hsl(var(--swf-line-main))]` |
| 强调边框 | 黑 14% | 白 12% | `border-[hsl(var(--swf-line-dark))]` |
| 分隔线 | 黑 4% | 白 3% | `border-[hsl(var(--swf-line-light))]` |
| 悬停底 | 暖黑 4% | 白 4% | `hover:bg-[hsl(var(--swf-fill-light))]` |
| 选中底 | 暖黑 6% | 白 6% | `bg-[hsl(var(--swf-fill-main))]` |
| 按下 / 最深填充 | 暖黑 8% | 白 8% | `active:bg-[hsl(var(--swf-fill-dark))]` |
| 主按钮 | `#1a1a19` / 白字 | `#f2f2f2` / 黑字 | `bg-primary text-primary-foreground` |
| 链接文字 | `#005fb3` | `#489ce6` | `text-[hsl(var(--swf-link-text))]` |
| 链接图标 / 进度 | `#0081f2` | `#1a93fe` | `text-[hsl(var(--swf-link))]` |
| 文本选中底 | `#b8d3f8` | `#6580a5` | `::selection`，已全局挂好 |

**四层背景**：侧栏 → 页面底 → 卡片 → 浮层。浅色下侧栏比页面底**深**，深色下侧栏比页面底**浅**——方向相反，但"侧栏永远比主区更靠前"这个关系不变。不要把侧栏和页面底设成同一个值，那样整个左边会和内容区糊在一起。

**填充和描边一律用半透明**（`--swf-fill-*` / `--swf-line-*`），不要用实色。图标按钮、行悬停、分隔线经常浮在侧栏、卡片、浮层等不同底色上，同一组半透明值在哪层上都能保持相同的层次差，实色只在预期底色上对得上。

> 实色的 `--border` / `--accent` / `--swf-surface-active` 仍然保留，是给既有代码兜底的：聊天视图里有大量 `hsl(var(--border)/0.5)` 这类 alpha 修饰，而聊天视图会嵌进工厂作用域。**被 `/alpha` 修饰过的令牌自身不能带 alpha**，否则拼成 `hsl(0 0% 0% / 0.06 / 0.5)`，语法错误后整条声明失效，边框会安静地消失。新代码一律用 `--swf-fill-*` / `--swf-line-*`。

**实心语义按钮的前景色**：用 `--swf-on-semantic`，不要写 `text-white`。浅色下 success / warning / danger 三种底都是深色（配白字 5.65~5.74:1，配深字只有 3.0），深色下三种底都偏亮（配深字 6.23~10.65:1）——所以同一个主题内三者取值一致，一个令牌就够。改语义色亮度时必须回头重算这一项，两者是联动的。

**文字色使用限制**：`muted-foreground` 浅色下在页面底上 5.12:1、在 `muted` 底上 4.77:1，都过 AA；仍建议只用于辅助说明、时间戳、路径这类信息，关键次要信息（项目描述、任务副标题）用 `secondary-foreground`（6.12:1）。`swf-disabled-foreground` 不足 3:1，**只能用于禁用态**，不得承载任何用户需要读到的信息。

---

## 3. 排版

| 层级 | 字号 | 字重 | 颜色 | 用途 |
| --- | --- | --- | --- | --- |
| 页面标题 | 20px | 600 | foreground | 每页最多一个 |
| 区块标题 | 16px | 600 | foreground | 卡片组标题、面板标题 |
| 卡片标题 | 15px | 500 | foreground | 项目名、任务名 |
| 正文 | `text-sm`(16px) | 400 | foreground | |
| 次要 | `text-xs`(14px) | 400 | secondary-foreground | 描述、副标题 |
| 辅助 | 13px | 400 | muted-foreground | 时间、路径、计数 |
| 标签文字 | 12px | 500 | muted-foreground | chip / badge |
| 主标题（衬线） | 36px（移动端 28px） | 400 | foreground | **全产品仅软件工厂首页一处** |

- 字重只用 400 / 500 / 600。**禁止 700 及以上**，粗体不是层级手段。

### 衬线只给主标题一个元素

软件工厂首页的「你想搭建什么？」是全产品唯一的衬线元素，用 `.swf-serif`。Manus 也是这么做的——实测它整站只有主标题和一处推广文案是 Noto Serif SC，其余全部无衬线。

衬线在这里是**焦点标记，不是风格铺陈**。中文衬线一旦铺到列表和正文上，小字号的可读性会立刻垮掉。所以：

- **不要**把它做成 `--font-serif` 这类通用令牌。有了令牌，别处迟早会用上，然后就散了。
- **字重锁 400**。中文宋体一加粗，笔画交叉处就糊成一团，在非整数缩放比例下尤其明显。
- 英文和数字走 Georgia 兜底，系统自带，不额外下载。

**字体是按文案子集化的，只有 2KB。** 完整的思源宋体有 24MB，为七个字全量引入不合理。代价是这个子集**只含那句文案的字形**：

> 改了标题文案而没重新生成字体，浏览器会安静地退回无衬线——不报错、不打日志，标题就是不再是衬线了。

所以 `local_check.sh` 里有一道校验。改文案后跑：

```bash
uv run --with "fonttools[woff]" --with brotli python scripts/build_serif_subset.py
```
- 分区标题不用大写字母间距（`tracking-[0.04em]` + `uppercase` 那套去掉），中文场景没有意义。
- 等宽字体（`font-mono`）只用于：文件路径、分支名、commit hash、端口号、代码。**不用于装饰性文案**（当前 `AppDevPage.tsx` 里"暂无演示视频"这类提示用了 `font-mono`，要去掉）。

---

## 4. 形状、边框、阴影、动效

### 圆角

| 值 | 用于 |
| --- | --- |
| 6px | chip、tag、小徽标 |
| 8px | 按钮、输入框、图标按钮、下拉项 |
| 12px | 卡片、面板、代码块 |
| 16px | 对话框、聊天输入区外框 |
| 9999px | **仅**头像、状态点、数字徽标 |

现有的 `rounded-xl`(12) / `rounded-2xl`(16) / `rounded-[14px]` 混用要统一到上表。

### 边框

- 所有卡片、面板、输入框：`1px solid hsl(var(--border))`。
- 输入框、下拉触发器这类需要"可点"暗示的：`hsl(var(--swf-border-strong))`。
- 聚焦：`border-color` 变为 `hsl(var(--ring))`，**不加彩色 ring**。当前的 `focus-within:ring-2 focus-within:ring-primary/15`、`focus-within:ring-4` 全部去掉，改成边框变色。

### 阴影

只有两种情况有阴影：

| 场景 | 写法 |
| --- | --- |
| 浮层（下拉、弹窗、Toast、Popover） | `shadow-[var(--swf-shadow-overlay)]` |
| 拖拽中的元素 | `shadow-[var(--swf-shadow-raised)]` |

其余一律无阴影。当前代码里的 `shadow-sm`、`shadow-md`、`hover:shadow-lg`、`shadow-[0_4px_12px_rgba(...)]` 在软件工厂范围内全部删除。

### 动效

- 允许过渡的属性只有：`background-color`、`border-color`、`color`、`opacity`。
- 时长 `120ms`，缓动 `ease-out`。写法：`transition-colors duration-[120ms] ease-out`。
- **禁止** `transform` 过渡（位移、缩放）、禁止 `transition-all`。
- 例外：加载 spinner（`animate-spin`）、骨架屏微光、面板展开收起的宽度过渡保留。

---

## 5. 组件规范

### 5.1 按钮

四种，不要再有第五种。

| 类型 | 浅色 | 深色 | 用途 |
| --- | --- | --- | --- |
| 主要 | `#1a1a19` 底 + 白字 | `#f2f2f2` 底 + 黑字 | 一屏一个：新建项目、发布、确认 |
| 次要 | 透明底 + 1px border + foreground | 同左 | 取消、返回、次级操作 |
| 文字 | 无底无框 + secondary-foreground，悬停变 foreground + accent 底 | 同左 | 工具栏、行内操作 |
| 危险 | 透明底 + danger 边框 + danger 文字；确认弹窗内才用实心 danger | 同左 | 删除 |

高度三档：`h-8`(32px) 紧凑工具栏 / `h-9`(36px) 默认 / `h-10`(40px) 表单主操作。左右内边距 `px-3`（h-8）、`px-4`（h-9/h-10）。

```tsx
// 主要
className="inline-flex h-9 items-center justify-center gap-2 rounded-[8px] bg-primary px-4 text-sm font-medium text-primary-foreground transition-colors duration-[120ms] ease-out hover:bg-[hsl(var(--swf-primary-hover))] disabled:opacity-40"

// 次要
className="inline-flex h-9 items-center justify-center gap-2 rounded-[8px] border border-[hsl(var(--swf-border-strong))] bg-transparent px-4 text-sm font-medium text-foreground transition-colors duration-[120ms] ease-out hover:bg-accent disabled:opacity-40"

// 文字
className="inline-flex h-9 items-center justify-center gap-2 rounded-[8px] px-3 text-sm text-secondary-foreground transition-colors duration-[120ms] ease-out hover:bg-accent hover:text-foreground disabled:opacity-40"
```

### 5.2 图标按钮 —— 统一组件

**这是本次改造中唯一允许新增的组件。** 散落的图标按钮是"图标不居中"的根源，靠逐个修改治不好。

新建 `web/apps/web/src/components/common/IconButton.tsx`：

```tsx
import type { LucideIcon } from "lucide-react"
import { forwardRef, type ButtonHTMLAttributes } from "react"

/** 容器与图标尺寸成对固定，差值恒为偶数，保证居中后不落在半像素上。 */
const SIZES = {
  sm: { box: "h-6 w-6", icon: 14 },   // 24px 容器，密集列表内的行内操作
  md: { box: "h-8 w-8", icon: 16 },   // 32px 容器，默认
  lg: { box: "h-9 w-9", icon: 18 },   // 36px 容器，工具栏主操作
} as const

/** 三种形态，对应 Manus 上实测到的三类图标按钮。 */
const VARIANTS = {
  plain: "rounded-[8px]",                                              // 页面上最多，工具栏与行内操作
  outlined: "rounded-full border border-[hsl(var(--swf-line-main))]",  // 浮在内容上、需自己交代边界
  solid: "rounded-full bg-primary text-primary-foreground hover:bg-[hsl(var(--swf-primary-hover))]",  // 一屏最多一个
} as const

const TONES = {
  default: "text-secondary-foreground hover:bg-[hsl(var(--swf-fill-light))] hover:text-foreground",
  strong: "text-foreground hover:bg-[hsl(var(--swf-fill-light))]",
  danger: "text-secondary-foreground hover:bg-[hsl(var(--swf-danger-soft))] hover:text-[hsl(var(--swf-danger))]",
} as const
```

完整实现见 `web/apps/web/src/components/common/IconButton.tsx`。三处关键取值都是实测对齐的：

- **默认前景用 `secondary-foreground`（`#5e5e5b`），不是 `muted-foreground`。** 图标比文字更需要成形，三级色在浅色下只有 3.5:1，图标描边会发灰。
- **悬停底用 `--swf-fill-light` 半透明，不用 `accent` 实色。** 图标按钮浮在侧栏、卡片、浮层、预览工具条上，底色各不相同。
- **选中态用 `--swf-fill-main`（6%），比悬停（4%）深一档**，这样从选中项上划过去是继续加深而不是变浅。

**使用规则（违反其一即为不合格）**：

1. 软件工厂内所有"只有一个图标、没有文字"的按钮，一律用 `IconButton`，不再手写 `<button>`。
2. **不得**给 `IconButton` 传 `p-*`、`h-*`、`w-*`。尺寸只能通过 `size` 选。
3. 需要非标准尺寸时，改这里的 `SIZES`，不要在调用处覆盖。
4. `label` 必填，不允许空字符串。
5. `solid` 一屏最多一个，且只给真正的主操作（发布、新建）。

### 5.3 图标居中的硬规则

即使不用 `IconButton`（比如 `<summary>`、`<a>`、被 Radix 包裹的触发器），也必须满足：

1. **居中方式用 `grid place-items-center`**，不用 `flex items-center justify-center`。单子元素场景 grid 更稳，且不受 `gap`、`line-height`、行盒基线影响。
2. **容器宽高固定且相等**，用 `h-N w-N`，不靠 padding 撑。
3. **图标尺寸必须是偶数**（12 / 14 / 16 / 18 / 20）。
4. **容器像素 − 图标像素必须是偶数**，保证一半是整数。
5. lucide 图标统一 `strokeWidth={2}`（Manus 实测值，lucide 默认值）。
6. 容器上**不写 padding**。

**第 3、4 条是当前"加号按钮看着偏"的真正原因。** 举例：`h-9`(36px) 容器里放 `size={17}` 的图标，两侧各余 `(36 − 17) / 2 = 9.5px`。浏览器把内容盒对齐到半像素，图标的 2px 描边被反锯齿摊到相邻两列物理像素上——看起来既发虚又像偏了半格。在 1x 屏和非整数缩放比例（125% / 150%）下最明显。

静态扫描确认软件工厂范围内有 **42 处**这种奇偶不匹配，本 PR 已全部修正；判定方法与自查脚本见附录 A。

> 说明：这 42 处是静态扫描（容器类名 + 图标 `size` 属性）逐处确认的，不是抽样估计。改完之后这个成因在软件工厂范围内不再存在。

### 5.4 输入框

```tsx
className="h-9 w-full rounded-[8px] border border-[hsl(var(--swf-border-strong))] bg-card px-3 text-sm text-foreground placeholder:text-muted-foreground transition-colors duration-[120ms] ease-out focus:border-[hsl(var(--ring))] focus:outline-none"
```

- 聚焦只变边框色，不加 ring、不加阴影。
- 搜索框左侧图标 `size={16}`，颜色 `text-muted-foreground`。
- 聊天输入区外框用 `--swf-radius-xl`(16px) + `border` + `bg-card`，无阴影。

### 5.5 卡片

```tsx
className="flex flex-col rounded-[12px] border border-border bg-card p-4 transition-colors duration-[120ms] ease-out hover:border-[hsl(var(--swf-border-strong))]"
```

- 悬停**只**加深边框，不位移、不加阴影、不变底色。
- 卡片内的图标容器：`grid h-8 w-8 place-items-center rounded-[8px] bg-muted text-muted-foreground`。**不使用彩色底**。
- 项目 / 模板卡片的封面占位：纯 `bg-muted` + 居中的线性图标，去掉斜条纹渐变。

### 5.6 标签与状态

```tsx
// 中性标签（默认，绝大多数场景）
className="inline-flex h-5 items-center rounded-[6px] bg-muted px-1.5 text-[12px] font-medium text-muted-foreground"

// 状态标签：仅成功 / 警告 / 失败三种
className="inline-flex h-5 items-center gap-1 rounded-[6px] bg-[hsl(var(--swf-success-soft))] px-1.5 text-[12px] font-medium text-[hsl(var(--swf-success))]"
```

- 状态点：`h-1.5 w-1.5 rounded-full` + 对应语义色。
- Git 变更标记：新增用 success、删除用 danger、修改用 `foreground`（不用蓝色/紫色）。
- **头像不用彩色底**。统一 `bg-muted` + `text-secondary-foreground` 的首字母，或真实头像图。当前的 `bg-violet-50 text-violet-600` 这类去掉。
- **分支名、标签、ID 这类不用彩色**，一律中性 chip。

---

## 6. 双主题验收

浅色和深色**各走一遍**下列路径，两边都要看：

1. `/projects` 首页 —— 快捷卡片、最近项目、模板网格、模板封面占位
2. `/projects/list` 项目列表 —— 搜索框、筛选、项目卡片、空态
3. `/projects/templates/:id` 模板详情 —— 演示视频区（含"暂无视频"占位）
4. `/p/:id/chat` 对话 —— 消息气泡、工具调用、输入区、加号菜单、技能条
5. `/p/:id/tasks` 任务看板 —— 任务卡、状态标签、任务详情弹窗
6. `/p/:id/git` —— 变更列表、diff 高亮、提交区
7. `/p/:id/files` —— 文件树、预览页签
8. `/p/:id/publish` —— 发布面板、访问地址
9. 左侧栏：展开态 + 折叠态 + 搜索弹层 + 项目右键菜单
10. 移动端：抽屉、页签栏、紧凑输入框
11. **所有下拉菜单、Popover、Tooltip、确认弹窗、Toast**（Portal 陷阱，必须手动逐个点开）

每条都要确认：

- [ ] 看不到蓝 / 紫 / 琥珀等装饰色，彩色只出现在成功 / 警告 / 失败状态上
- [ ] 一屏内深色实心块不超过一个
- [ ] 卡片和面板无阴影，悬停不位移
- [ ] 深色下浮层比卡片亮一档（能看出层次，不是糊成一片）
- [ ] 浅色下正文不发虚（用了 `foreground` 不是 `muted-foreground`）
- [ ] 图标按钮里的图标目视居中，不发虚
- [ ] 切主题后不需要刷新，且不闪烁

同时确认**智能助手完全没变**：`/`、`/chat`、`/history` 在两种主题下与改造前逐屏一致。

---

## 7. 改造拆分

按可交付价值拆，每个 PR 控制在 8 个文件内。**PR 1 必须先合**，后面的可以并行。

| PR | 范围 | 主要文件 |
| --- | --- | --- |
| 1 | 令牌 + `IconButton` + 根容器挂 `data-surface` | `app.css`、`components/common/IconButton.tsx`、`AppDevPage.tsx`、`AgentBoardProjectPage.tsx`、`TaskTreePage.tsx`、`AppDevDraftLayout.tsx` |
| 2 | 首页 / 模板 / 项目列表去彩色 | `studio/app-dev/**` |
| 3 | 左侧栏 | `FactoryWorkspaceSidebar.tsx` |
| 4 | 项目页顶栏 + 右侧面板 + 弹层 scope | `AgentBoardProjectPage.tsx`、`RightPanel.tsx`、`AgentBoardHeader.tsx`、`FilePreviewTab.tsx` |
| 5 | 任务看板 / 待办 / 计划树 | `AgentBoardPanel.tsx`、`MyTodosView.tsx`、`ProjectTasksView.tsx`、`ProjectMembers.tsx`、`TaskTreePage.tsx` |
| 6 | Git 面板 + 移动端 | `git-graph/**`、`mobile/factory/**`、`app.css` 移动端段 |
| 7 | 图标按钮统一替换 + 半像素偏移修正 | 跨文件，按附录 A 的扫描脚本定位 |

PR 描述里写清"本 PR 不做什么"，尤其要写明未覆盖到哪些页面，避免 review 反复提"另一处没改"。

---

## 8. 自查命令

提交前在 `web/apps/web/` 下跑，**输出应为空**（附录 A 的行除外）：

```bash
# 1. 软件工厂范围内不应再有硬编码 hex 颜色
grep -rn "\[#[0-9a-fA-F]\{3,8\}\]" \
  src/components/studio/app-dev src/components/agent-board \
  src/pages/AgentBoardProjectPage.tsx src/pages/TaskTreePage.tsx \
  src/components/mobile/factory

# 2. 不应再有装饰性彩色
grep -rnE "(bg|text|border|ring|from|to)-(blue|emerald|green|violet|purple|amber|orange|sky|cyan|indigo|pink|teal|yellow)-[0-9]{2,3}" \
  src/components/studio/app-dev src/components/agent-board \
  src/pages/AgentBoardProjectPage.tsx src/pages/TaskTreePage.tsx

# 2b. 不应再有 Tailwind 固定灰阶（它们不跟令牌走，切主题时不会变）
grep -rnE "(bg|text|border|divide)-(zinc|slate|gray|neutral|stone)-[0-9]{2,3}" \
  src/components/studio/app-dev src/components/agent-board \
  src/pages/AgentBoardProjectPage.tsx src/pages/TaskTreePage.tsx \
  src/components/mobile/factory

# 3. 不应有悬停位移、放大阴影、transition-all
grep -rnE "hover:-translate-y|hover:shadow-(md|lg|xl)|transition-all" \
  src/components/studio/app-dev src/components/agent-board \
  src/pages/AgentBoardProjectPage.tsx src/pages/TaskTreePage.tsx

# 4. 图标尺寸不应有奇数
grep -rn "size={\(9\|11\|13\|15\|17\|19\|21\|23\)}" \
  src/components/studio/app-dev src/components/agent-board \
  src/pages/AgentBoardProjectPage.tsx src/pages/TaskTreePage.tsx \
  src/components/layout src/components/mobile

# 5. 图标描边统一 2，不应再有 1.75
grep -rn "strokeWidth={1.75}" \
  src/components/studio/app-dev src/components/agent-board src/components/common \
  src/pages/AgentBoardProjectPage.tsx src/pages/TaskTreePage.tsx
```

改动波及范围前先读 `.claude/skills/coverage-scan/SKILL.md`——软件工厂的同一个视觉元素常有桌面 / 移动 / 折叠三个入口，漏改一个不会报错。

---

## 附录 A：图标半像素偏移的判定与扫描

本 PR 已把软件工厂范围内的 42 处全部修正。这里保留判定方法，供后续新增图标按钮时自查——不列行号，行号改一次就过期。

### 怎么判定

设容器边长为 `B`（`h-8` = 32px），图标 `size` 为 `S`，则单边留白是 `(B − S) / 2`。

- `B` 与 `S` **同为偶数** → 留白是整数 → 正确
- `B` 与 `S` **奇偶不同** → 留白是 `x.5` → 图标内容盒落在半像素上，2px 描边被反锯齿摊到相邻两列物理像素，视觉上既发虚又像偏了半格

在 1x 屏和 125% / 150% 系统缩放下最明显，2x 屏上不容易察觉——所以**不能只在 Mac 视网膜屏上验收**。

### 扫描命令

在 `web/apps/web/` 下执行，输出应为空：

```bash
# 软件工厂范围内不应出现奇数图标尺寸
grep -rn "size={\(9\|11\|13\|15\|17\|19\|21\|23\)}" \
  src/components/studio/app-dev src/components/agent-board \
  src/pages/AgentBoardProjectPage.tsx src/pages/TaskTreePage.tsx \
  src/components/layout src/components/mobile
```

需要跨全仓库核对容器与图标是否配对时，用这段脚本（它会解析 `<button>` / `<summary>` 的类名与其中的图标尺寸）：

```bash
python3 - <<'EOF'
import re, pathlib
SCOPE = ["components/studio/app-dev", "components/agent-board",
         "pages/AgentBoardProjectPage.tsx", "pages/TaskTreePage.tsx",
         "components/layout", "components/mobile"]
files = []
for s in SCOPE:
    p = pathlib.Path("src") / s
    files += [p] if p.is_file() else sorted(p.rglob("*.tsx"))
for f in files:
    lines = f.read_text(encoding="utf-8").split("\n")
    for i, line in enumerate(lines):
        if not re.search(r"<(button|summary)\b", line):
            continue
        block = "\n".join(lines[i:i + 14])
        m = re.search(r'className=(?:"([^"]*)"|\{`([^`]*)`\}|\{"([^"]*)"\})', block)
        cls = next((g for g in (m.groups() if m else ()) if g), "") if m else ""
        icon = re.search(r"<[A-Z][A-Za-z0-9]*\s+size=\{(\d+)\}", block)
        hm = re.search(r"\bh-(\d+)\b", cls)
        if not (cls and icon and hm):
            continue
        box, size = int(hm.group(1)) * 4, int(icon.group(1))
        if (box - size) % 2:
            print(f"{f}:{i + 1}  容器 {box}px / 图标 {size}px → 偏移 {(box - size) / 2}px")
EOF
```

### 修法

优先换用 `IconButton`（见 §5.2），它把容器与图标尺寸绑成了三组固定搭配。确实不能换的（`<summary>`、Radix 触发器），把图标调到相邻偶数即可：`9→10`、`11→12`、`13→14`、`15→16`、`17→18`。

## 附录 B：Manus 实测令牌对照

来源：`files.manuscdn.com/webapp/_next/static/chunks/*.css`（2026-08-05 抓取），共提取到 118 个令牌，下面是与本规范相关的部分。**中性色、背景分层、填充描边、图标按钮全部照 Manus 原值取**；只有对比度不达标的几项按无障碍调整，见末尾。

| 语义 | Manus 令牌 | 浅色 | 深色 |
| --- | --- | --- | --- |
| 侧栏底 | `--background-nav` | `#f0f0f0` | `#1f1f1f` |
| 页面底 | `--background-gray-main` | `#f8f8f7` | `#1a1a1a` |
| 卡片 | `--background-card` | `#fafafa` | `#1c1c1c` |
| 浮层 | `--background-menu-white` | `#fff` | `#242424` |
| 代码 / 画布底 | `--background-code-bg` | `#f0f0ef` | `#1c1c1c` |
| 正文 | `--text-primary` | `#34322d` | `#dadada` |
| 次要文字 | `--text-secondary` | `#5e5e5b` | `#acacac` |
| 三级文字 | `--text-tertiary` | `#858481` | `#7f7f7f` |
| 禁用文字 | `--text-disable` | `#b9b9b7` | `#5f5f5f` |
| 图标默认色 | `--icon-secondary` | `#5e5e5b` | `#acacac` |
| 分隔线 | `--border-light` | `#0000000a` | `#ffffff08` |
| 常规边框 | `--border-main` | `#0000000f` | `#ffffff0f` |
| 强调边框 | `--border-dark` | `#00000024` | `#ffffff1f` |
| 悬停填充 | `--fill-tsp-white-light` | `#37352f0a` | `#ffffff0a` |
| 选中填充 | `--fill-tsp-white-main` | `#37352f0f` | `#ffffff0f` |
| 按下填充 | `--fill-tsp-white-dark` | `#37352f14` | `#ffffff14` |
| 主按钮底 | `--Button-black` | `#1a1a19` | `#fffffff2` |
| 主按钮字 | `--text-onblack` | `#fff` | `#000000e5` |
| 成功 | `--function-success` | `#25ba3b` | `#5eb92d` |
| 成功浅底 | `--function-success-tsp` | `#25ba3b14` | `#5eb92d1f` |
| 警告 | `--function-warning` | `#efa201` | `#ffbf36` |
| 警告浅底 | `--function-warning-tsp` | `#efa2011f` | `#ffbf361f` |
| 失败 | `--function-error` | `#fb494f` | `#eb4d4d` |
| 失败浅底 | `--function-error-tsp` | `#f25a5a14` | `#eb4d4d1f` |
| 阴影 XS / S / M | `--shadow-XS/S/M` | `#00000005` / `#0000000a` / `#0000000f` | `#00000014` / `#00000029` / `#00000047` |

Manus 的填充和边框**全部是半透明**，不是实色。这不是实现细节而是分层方式：同一组值叠在侧栏、页面底、卡片、浮层上都保持相同的层次差。本规范照搬这一点，见 §2 的 `--swf-fill-*` / `--swf-line-*`。

### 两处有意不同

1. **不复刻"选中项悬停变浅"**。Manus 侧栏选中项底是 `--fill-tsp-white-main`(6%)、悬停却是 `--fill-tsp-white-light`(4%)，从选中项上划过去颜色会变浅。本规范里选中(6%)始终比悬停(4%)深。
2. **不复刻 17px 图标**。Manus 有一处 32px 容器放 17px 图标，单边留白 7.5px，图标落在半像素上（成因见附录 A）。本规范要求容器与图标尺寸差为偶数。

### 按无障碍调整的几项

这三项照搬 Manus 原值会低于 WCAG AA 的 4.5:1。软件工厂面向财务、法务这类长时间读文字的用户，这里不是观感取舍而是能不能读的问题，所以按对比度调整：

| 项目 | Manus 原值 | 原值实测 | 本规范取值 | 调整后 |
| --- | --- | --- | --- | --- |
| 浅色三级文字 | `#858481` | 3.52:1（侧栏底上 3.28:1） | `#6b6a66` | 5.12:1 |
| 深色三级文字 | `#7f7f7f` | 4.35:1 | `#8a8a8a` | 4.77:1 |
| 浅色语义色 | `#25ba3b` / `#efa201` / `#fb494f` | 在自身 8~12% 透明底上 2.25 / 1.85 / 2.95:1 | 调深 | 4.65 / 4.60 / 4.61:1 |
| 深色语义色 | `#5eb92d` / `#ffbf36` / `#eb4d4d` | 4.17~8.15:1（已达标） | 再提亮一档 | 5.05~7.84:1 |

语义色要调深，是因为它们要放在同色 8%~12% 的透明底上**当文字用**（状态标签、提示条）。合成之后底色很浅，文字必须够深。这组值是在实际构建产物上量出来的，不是估算。

链接色同理：Manus 的亮蓝 `#0081f2` 当文字只有 3.64:1，所以它自己另有一支 `--text-blue-dark #005fb3`（6.01:1）。本规范照搬这个分工，见 `--swf-link` / `--swf-link-text`。
