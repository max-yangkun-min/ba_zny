# 视觉规范（DESIGN）

本规范约束**整个前端**——智能助手、软件工厂、Studio、技能编辑器、设置、移动端，一套令牌，浅色深色各一份。

风格参照 Manus、Codex、OpenRouter。其中 Manus 的设计令牌是从它公开的 CSS bundle（`files.manuscdn.com/webapp/_next/static/chunks/*.css`）实测提取的，下文所有颜色数值都能追溯到实测值或由实测值按对比度调整而来，不是凭感觉取的。

---

## 0. 范围与边界

### 本规范覆盖

`web/apps/web/src/` 下的全部产品界面。没有例外产品面，也没有第二套配色。

### 本规范明确不做

1. **不改 `web/apps/web/src/components/ui/`**（shadcn 复制来的代码）。
2. **不改字号尺度**。`web/packages/ui/src/styles/theme.css` 里 `--text-xs: 0.875rem` 等上调过的一档是为非技术用户定的，保留。
3. **不改任何组件的 DOM 结构、交互逻辑、接口**。这是纯视觉规范。
4. **不引入新依赖**、不引入外部 CDN 字体或图标。
5. **不新增环境变量**、不加主题相关的后端配置。
6. **不管内容型富卡片**。`agent/components/card/cards/**`（航班、酒店、行程、作战推演这些示例卡片）的颜色是内容本身的一部分，不按界面语义走。
7. **不管流程图与可视化的分类色**。`SolutionFlowView`、`SkillVisualization`、`FlowView` 这类图上的颜色在编码信息，不是装饰。

---

## 1. 三条判据

改动拿不准时按这三条判：

**判据一：颜色只表达"层级"和"状态"，不表达"品味"。**
中性灰负责层级（哪个在前、哪个是背景），彩色只在表达成功 / 失败 / 警告时出现，且只出现在小面积（状态点、边框、图标、浅底标签）。

两个例外：

- **蓝色**（`--swf-link` / `--swf-link-text`）只给链接和文本选中——Manus 也只在这两处用它。它不是强调色，不做主按钮、不做选中态、不做徽标、不做分类色。
- **`--brand`** 是身份标识色，只给头像和 Logo。头像回答的是"这是谁"，不是界面语义，所以它不跟着 `--primary` 一起变成近黑。全站只有这一个令牌还带品牌色相。

除此之外整个产品看不到第三个色相。**"进行中""思考中"这类过程态一律走中性灰**——它们是过程不是结果，不该跟成功失败抢注意力。

**判据二：分隔靠 1px 边框和背景层差，不靠阴影和位移。**
卡片默认无阴影。悬停不位移、不放大、不加大阴影，只换背景色或边框色。阴影只属于真正浮在页面之上的东西：下拉菜单、弹窗、Toast。

唯一的例外是**输入框（`ChatInput.tsx` 主聊天输入框、`HomeInput.tsx` 首页输入框）**：常驻一圈浅蓝软光（不是 `--brand`，是单独取的一个偏浅的蓝色值，`--brand` 本身饱和度太高不适合大面积常驻），聚焦/拖拽时更明显，克制在这一个容器上，不做位移、不放大。这是刻意开的口子，不代表阴影/发光规则松动——**不要把这个模式扩散到卡片、按钮或其他容器**，新增阴影前先看是不是真的落在这唯二两类场景里（浮层，或这两个已知例外）。

**判据三：主操作是唯一的深色实心块。**
浅色主题下主按钮是近黑底白字，深色主题下反过来是近白底黑字。一屏之内实心深色块最多一个。其余按钮一律是"透明底 + 1px 边框"或"纯文字"。

唯一的例外还是**输入框区域的发送按钮**（同上，`ChatInput.tsx` / `HomeInput.tsx`）：用的是判据二那个浅蓝而不是 `--primary` 的近黑，麦克风闲置态图标也用同一个浅蓝做底色。这三处（发光边框、麦克风底色、发送按钮）算一整套输入框专属的蓝色强调，不要单独抽出其中一条套到别的按钮上，也不要把 `--primary` 改成蓝——那会让全站所有主按钮都变色。

### 反面清单（不得再出现）

- 装饰性彩色主色（蓝 `#2f6df6`、紫 `#8B5CF6`、青 `#06B6D4` 这类）
- 渐变 `bg-gradient-to-br from-... to-...`
- 彩色阴影 `shadow-[0_4px_12px_rgba(47,109,246,0.24)]`、彩色发光 `shadow-[0_0_0_3px_rgba(52,211,153,0.18)]`
- 悬停位移 `hover:-translate-y-0.5`、悬停放大阴影 `hover:shadow-md` / `hover:shadow-lg`
- 用装饰色区分同类元素（紫色头像底、蓝色徽标、彩色分类点）
- 斜条纹占位底 `bg-[repeating-linear-gradient(135deg,...)]`
- Tailwind 固定灰阶（`bg-zinc-800`、`text-slate-300`）——它们不跟令牌走，切主题时不会变

---

## 2. 令牌

### 单一来源

全部令牌定义在 `web/packages/ui/src/styles/`：

| 文件 | 作用 |
| --- | --- |
| `tokens.css` | 浅色 / 深色令牌与动效令牌的取值（写成 `@utility blade-theme-*`，不直接挂选择器） |
| `theme.css` | `@theme inline`：把令牌注册成 Tailwind 色板与字号尺度 |
| `document.css` | 普通文档的挂载点：`:root, [data-theme="light"]` / `[data-theme="dark"]` |
| `shadow.css` / `scoped.css` | `<blade-chat>` Shadow DOM（`:host`）与 npm 包（`.blade-chat`）的挂载点 |

内置 Web 的 `src/app.css`、插件侧栏用的 `src/agent/style.css`、`agent-react` 的两个 Tailwind 入口都引这一份。**不要在任何入口里另抄一份令牌**——抄过一次，改完一边另一边就对不上，规范上写的值和实际生效的值不同，比没有规范更糟。同理，**这份文档里不再抄 CSS**，下面的速查表只讲语义和用法，具体数值一律以 `tokens.css` 为准。

`@theme inline` 把 Tailwind 色板定义成 `--color-background: hsl(var(--background))` 这种**运行时引用**，不是构建期常量。所以改令牌就能让 `bg-background`、`text-foreground`、`border-border` 这些工具类自动跟着变，不需要改任何组件的 class。这也是为什么改造的重点是"删掉硬编码色"而不是"替换成新色"。

主题切换仍然是全局的：`ui-store.ts` 往 `<html>` 上写 `data-theme="light|dark"`。**不存在作用域令牌**——历史上软件工厂有一套 `data-surface="factory"` 覆盖，全站统一之后已删除，不要再引入第二套。

### 令牌命名的历史包袱

`--swf-*` 前缀来自 software factory——那套令牌最早只服务软件工厂。现在它们是全站令牌，前缀已经名不副实，但改名会产生几百处纯机械 diff、淹没真正的改动，所以留着。**新令牌不要再沿用这个前缀**，直接用语义名。

### 颜色速查表

| 用途 | 浅色 | 深色 | Tailwind 写法 |
| --- | --- | --- | --- |
| 侧栏底 | `#f0f0f0` | `#1f1f1f` | `bg-sidebar-bg` |
| 页面底 | `#f7f7f7` | `#1a1a1a` | `bg-background` |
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
| 头像 / Logo | 品牌蓝 | 品牌蓝（提亮） | `bg-[hsl(var(--brand))]` |
| 链接文字 | `#005fb3` | `#489ce6` | `text-[hsl(var(--swf-link-text))]` |
| 链接图标 / 进度 | `#0081f2` | `#1a93fe` | `text-[hsl(var(--swf-link))]` |
| 文本选中底 | `#b8d3f8` | `#6580a5` | `::selection`，已全局挂好 |

**四层背景**：侧栏 → 页面底 → 卡片 → 浮层。浅色下侧栏比页面底**深**，深色下侧栏比页面底**浅**——方向相反，但"侧栏永远比主区更靠前"这个关系不变。不要把侧栏和页面底设成同一个值，那样整个左边会和内容区糊在一起。

**填充和描边一律用半透明**（`--swf-fill-*` / `--swf-line-*`），不要用实色。图标按钮、行悬停、分隔线经常浮在侧栏、卡片、浮层等不同底色上，同一组半透明值在哪层上都能保持相同的层次差，实色只在预期底色上对得上。

> 实色的 `--border` / `--accent` / `--swf-surface-active` 仍然保留，是给既有代码兜底的：代码里有大量 `hsl(var(--border)/0.5)` 这类 alpha 修饰。**被 `/alpha` 修饰过的令牌自身不能带 alpha**，否则拼成 `hsl(0 0% 0% / 0.06 / 0.5)`，语法错误后整条声明失效，边框会安静地消失。新代码一律用 `--swf-fill-*` / `--swf-line-*`。

**实心语义按钮的前景色**：用 `--swf-on-semantic`，不要写 `text-white`。浅色下 success / warning / danger 三种底都是深色（配白字 5.65~5.74:1，配深字只有 3.0），深色下三种底都偏亮（配深字 6.23~10.65:1）——所以同一个主题内三者取值一致，一个令牌就够。改语义色亮度时必须回头重算这一项，两者是联动的。

> **`text-white` 是个陷阱。** 它在深色底上没问题，但令牌化时如果底色被换成了 `bg-muted`（浅底），白字就彻底看不见了，而且不会有任何报错。看到 `text-white` 就要回头确认它的底色是不是还是深的。

**文字色使用限制**：`muted-foreground` 浅色下在页面底上 5.12:1、在 `muted` 底上 4.77:1，都过 AA；仍建议只用于辅助说明、时间戳、路径这类信息，关键次要信息（项目描述、任务副标题）用 `secondary-foreground`（6.12:1）。`swf-disabled-foreground` 不足 3:1，**只能用于禁用态**，不得承载任何用户需要读到的信息。

> 同理，**不要用 `opacity-70` 去表达"已完成 / 已回答"**。历史消息、已回答的选择题仍然是用户要读的内容，压透明度只会让它变得难读。用中性文字色区分"选了/没选"，不要用透明度区分"能改/不能改"。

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
| 主标题（衬线） | 36px（移动端 28px） | 400 | foreground | **全产品仅两个首页的 hero 标题** |

- 字重只用 400 / 500 / 600。**禁止 700 及以上**，粗体不是层级手段。
- 分区标题不用大写字母间距（`tracking-[0.04em]` + `uppercase` 那套去掉），中文场景没有意义。
- 等宽字体（`font-mono`）只用于：文件路径、分支名、commit hash、端口号、代码。**不用于装饰性文案**。

### 衬线只给两个首页的 hero 标题

智能助手首页的问候语和软件工厂首页的「你想搭建什么？」，用 `.swf-serif`。全产品不该有第三处。Manus 也是这么做的——实测它整站只有主标题和一处推广文案是 Noto Serif SC，其余全部无衬线。

衬线在这里是**焦点标记，不是风格铺陈**。中文衬线一旦铺到列表和正文上，小字号的可读性会立刻垮掉。所以：

- **不要**把它做成 `--font-serif` 这类通用令牌。有了令牌，别处迟早会用上，然后就散了。
- **字重锁 400**。中文宋体一加粗，笔画交叉处就糊成一团，在非整数缩放比例下尤其明显。
- 英文和数字走 Georgia 兜底，系统自带，不额外下载。

**字体是按文案子集化的，5.7KB。** 完整的思源宋体有 24MB，为二十几个字全量引入不合理。代价是这个子集**只含那几句文案的字形**：

> 改了标题文案而没重新生成字体，浏览器会安静地退回无衬线——不报错、不打日志，标题就是不再是衬线了。

`scripts/build_serif_subset.py` 直接从组件里读文案，所以文案必须保持它能扫到的形式：

| 位置 | 形式 |
| --- | --- |
| 软件工厂 hero | 元素上带 `data-serif-title` 标记 |
| 智能助手问候语 | `GreetingHeader.tsx` 里的 `GREETING_MESSAGES` 数组字面量 |

问候语按时段轮换，四句都要在数组里——漏一句只有那个时段的标题掉回无衬线，这种缺陷在 review 里根本看不出来。

`local_check.sh` 里有一道校验兜底。改文案后跑：

```bash
uv run --with "fonttools[woff]" --with brotli python scripts/build_serif_subset.py
```

---

## 4. 形状、边框、阴影、动效

### 圆角

| 值 | 用于 |
| --- | --- |
| 6px | chip、tag、小徽标 |
| 8px | 按钮、输入框、图标按钮、下拉项 |
| 12px | 卡片、面板、代码块 |
| 16px | 对话框 |
| 22px | 聊天输入区外框（唯一的特例，见下） |
| 9999px | **仅**头像、状态点、数字徽标 |

聊天输入区是全站视觉重心，圆角比对话框再大一档，让它读起来像一个"可以往里写字的槽"而不是一个面板。这是有意的例外，别的地方不要用 22px。

### 边框

- 所有卡片、面板、输入框：`1px solid hsl(var(--border))`。
- 输入框、下拉触发器这类需要"可点"暗示的：`hsl(var(--swf-border-strong))`。
- 聚焦：`border-color` 变为 `hsl(var(--ring))`，**不加彩色 ring**。

### 阴影

只有两种情况有阴影：

| 场景 | 写法 |
| --- | --- |
| 浮层（下拉、弹窗、Toast、Popover） | `shadow-[var(--swf-shadow-overlay)]` |
| 拖拽中的元素 | `shadow-[var(--swf-shadow-raised)]` |

其余一律无阴影。`shadow-sm` / `shadow-md` / `shadow-lg` / `shadow-xl` / `shadow-2xl` 都不要再出现。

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

### 5.2 图标按钮

统一用 `web/apps/web/src/components/common/IconButton.tsx`。散落的手写图标按钮是"图标不居中"的根源，靠逐个修改治不好。

三处关键取值都是实测对齐的：

- **默认前景用 `secondary-foreground`（`#5e5e5b`），不是 `muted-foreground`。** 图标比文字更需要成形，三级色在浅色下只有 3.5:1，图标描边会发灰。
- **悬停底用 `--swf-fill-light` 半透明，不用 `accent` 实色。** 图标按钮浮在侧栏、卡片、浮层、预览工具条上，底色各不相同。
- **选中态用 `--swf-fill-main`（6%），比悬停（4%）深一档**，这样从选中项上划过去是继续加深而不是变浅。

**使用规则（违反其一即为不合格）**：

1. "只有一个图标、没有文字"的按钮，一律用 `IconButton`，不再手写 `<button>`。
2. **不得**给 `IconButton` 传 `p-*`、`h-*`、`w-*`。尺寸只能通过 `size` 选。
3. 需要非标准尺寸时，改组件里的 `SIZES`，不要在调用处覆盖。
4. `label` 必填，不允许空字符串。
5. `solid` 一屏最多一个，且只给真正的主操作。

### 5.3 图标居中的硬规则

即使不用 `IconButton`（比如 `<summary>`、`<a>`、被 Radix 包裹的触发器），也必须满足：

1. **居中方式用 `grid place-items-center`**，不用 `flex items-center justify-center`。单子元素场景 grid 更稳，且不受 `gap`、`line-height`、行盒基线影响。
2. **容器宽高固定且相等**，用 `h-N w-N`，不靠 padding 撑。
3. **图标尺寸必须是偶数**（12 / 14 / 16 / 18 / 20）。
4. **容器像素 − 图标像素必须是偶数**，保证一半是整数。
5. lucide 图标统一 `strokeWidth={2}`（Manus 实测值，lucide 默认值）。
6. 容器上**不写 padding**。

**第 3、4 条是"加号按钮看着偏"的真正原因。** 举例：`h-9`(36px) 容器里放 `size={17}` 的图标，两侧各余 `(36 − 17) / 2 = 9.5px`。浏览器把内容盒对齐到半像素，图标的 2px 描边被反锯齿摊到相邻两列物理像素上——看起来既发虚又像偏了半格。在 1x 屏和非整数缩放比例（125% / 150%）下最明显，2x 屏上不容易察觉，所以**不能只在 Mac 视网膜屏上验收**。

判定方法与自查脚本见附录 A。

### 5.4 输入框

```tsx
className="h-9 w-full rounded-[8px] border border-[hsl(var(--swf-border-strong))] bg-card px-3 text-sm text-foreground placeholder:text-muted-foreground transition-colors duration-[120ms] ease-out focus:border-[hsl(var(--ring))] focus:outline-none"
```

- 聚焦只变边框色，不加 ring、不加阴影。
- 搜索框左侧图标 `size={16}`，颜色 `text-muted-foreground`。
- 聊天输入区外框见 §4 圆角表：22px + `border` + `bg-card`，无阴影。录音、计划模式、拖拽这些状态**只换边框色**，不发光。

### 5.5 卡片

```tsx
className="flex flex-col rounded-[12px] border border-border bg-card p-4 transition-colors duration-[120ms] ease-out hover:border-[hsl(var(--swf-border-strong))]"
```

- 悬停**只**加深边框，不位移、不加阴影、不变底色。
- 卡片内的图标容器：`grid h-8 w-8 place-items-center rounded-[8px] bg-muted text-muted-foreground`。**不使用彩色底**。
- 封面占位：纯 `bg-muted` + 居中的线性图标，不要斜条纹渐变。

### 5.6 标签与状态

```tsx
// 中性标签（默认，绝大多数场景）
className="inline-flex h-5 items-center rounded-[6px] bg-muted px-1.5 text-[12px] font-medium text-muted-foreground"

// 状态标签：仅成功 / 警告 / 失败三种
className="inline-flex h-5 items-center gap-1 rounded-[6px] bg-[hsl(var(--swf-success-soft))] px-1.5 text-[12px] font-medium text-[hsl(var(--swf-success))]"
```

- 状态点：`h-1.5 w-1.5 rounded-full` + 对应语义色。
- **"运行中""进行中""连接中"用中性色**，不用蓝色/绿色。它们是过程不是结果。
- Git 变更标记：新增用 success、删除用 danger、修改用 `foreground`（不用蓝色/紫色）。
- **头像不用彩色底**（`--brand` 那个圆形首字母除外，它是身份标识）。
- **分支名、标签、ID 这类不用彩色**，一律中性 chip。

### 5.7 聊天区

聊天视图（`src/agent/components/chat/`）同时服务智能助手、软件工厂和 SDK 外部接入方，**是全站复用最广的一块**。改它之前先确认三个入口都验证得到。

- 语义色走 `chat-theme.tsx` 的 `chatTone()`，不要在组件里直接写调色板类。需要新语义时加到那张表里。
- 布局定制走 `ChatViewClassNames`（`root` / `messageListContent` / `chatInputRoot` 等），不要加 `factory-` 这类产品面前缀的特例分支。
- 发现聊天内某个元素写死了颜色，正确做法是把硬编码值换成令牌（对所有入口都是改进），而不是加分支。

---

## 6. 双主题验收

浅色和深色**各走一遍**下列路径，两边都要看：

1. `/chat` 智能助手首页 —— 问候语、输入框、场景卡片
2. `/chat/:id` 对话 —— 消息气泡、工具调用、加号菜单、技能条、选择题卡片
3. `/history` 历史 —— 列表、搜索高亮、空态
4. `/projects` 软件工厂首页 —— 快捷卡片、最近项目、模板网格、模板封面占位
5. `/projects/list` 项目列表 —— 搜索框、筛选、项目卡片、空态
6. `/p/:id/chat` 项目对话
7. `/p/:id/tasks` 任务看板 —— 任务卡、状态标签、任务详情弹窗
8. `/p/:id/git` —— 变更列表、diff 高亮、提交区
9. `/p/:id/files` —— 文件树、预览页签
10. `/p/:id/publish` —— 发布面板、访问地址
11. 设置弹窗 —— 模型配置、API Key、运行时、环境变量
12. 左侧栏：展开态 + 折叠态 + 搜索弹层 + 右键菜单
13. 移动端：抽屉、页签栏、紧凑输入框
14. **所有下拉菜单、Popover、Tooltip、确认弹窗、Toast**（Portal 渲染到 body，必须手动逐个点开）

每条都要确认：

- [ ] 看不到蓝 / 紫 / 琥珀等装饰色，彩色只出现在成功 / 警告 / 失败状态上
- [ ] 一屏内深色实心块不超过一个
- [ ] 卡片和面板无阴影，悬停不位移
- [ ] 深色下浮层比卡片亮一档（能看出层次，不是糊成一片）
- [ ] 浅色下正文不发虚（用了 `foreground` 不是 `muted-foreground`）
- [ ] 实心底上没有看不见的白字
- [ ] 图标按钮里的图标目视居中，不发虚
- [ ] 切主题后不需要刷新，且不闪烁

---

## 7. 自查命令

提交前在 `web/apps/web/` 下跑。附录 A 提到的例外之外，输出应为空：

```bash
# 1. 不应再有装饰性彩色（内容型富卡片与流程图除外，见 §0）
rg -e "(bg|text|border|ring|fill|stroke|divide|decoration)-(blue|emerald|green|violet|purple|amber|orange|sky|cyan|indigo|pink|teal|yellow|rose|red)-[0-9]{2,3}" \
  src/agent/components/chat src/components/home src/components/layout \
  src/components/session src/components/common src/components/settings \
  src/components/studio/app-dev src/components/agent-board src/pages

# 2. 不应再有 Tailwind 固定灰阶（它们不跟令牌走，切主题时不会变）
rg -e "(bg|text|border|divide)-(zinc|slate|gray|neutral|stone)-[0-9]{2,3}" \
  src/agent/components/chat src/components/home src/components/layout \
  src/components/studio/app-dev src/components/agent-board src/pages

# 3. 不应有悬停位移、放大阴影、transition-all
rg -e "hover:-translate-y|hover:shadow-(md|lg|xl)|transition-all|shadow-(sm|md|lg|xl|2xl)\b" \
  src/agent/components/chat src/components/home src/components/layout \
  src/components/studio/app-dev src/components/agent-board src/pages

# 4. 图标尺寸不应有奇数
rg "size=\{(9|11|13|15|17|19|21|23)\}" \
  src/agent/components/chat src/components/home src/components/layout \
  src/components/studio/app-dev src/components/agent-board src/pages

# 5. 跟随主题的底色上不应写死白字（深色主题下 --primary 是近白，白字会消失）
rg "text-white" src --glob '!**/ui/**' \
  | rg "bg-(primary|card|background|muted|accent|popover)\b|bg-\[hsl\(var\("

# 6. 同一个令牌不应既当实色底又当文字色（那块文字在任何主题下都读不到）。
#    带 alpha 的底不算——bg-[hsl(var(--primary))]/10 是浅底配同色深字，合法。
rg -o "class[^\"]*\"[^\"]*\"" -r '$0' src --glob '*.tsx' --glob '!**/ui/**' \
  | rg "bg-\[hsl\(var\((--[a-z-]+)\)\)\](?!/)" --pcre2 -o \
  | sort -u

# 7. 令牌只应有一份定义
rg -c "^  --background:" src/app.css src/agent/style.css ../../packages/ui/src/styles/tokens.css
```

> 第 5、6 条是这套改造里返工最多的一类：**底色和文字撞在一起不会报错，只是那块文字消失了**，而且往往只在一个主题下出现。批量把调色板类换成令牌时最容易踩——原来 `bg-violet-600 text-white` 是深底白字，底色一旦被映射成中性浅底，白字就没了。

改动波及范围前先读 `.claude/skills/coverage-scan/SKILL.md`——同一个视觉元素常有桌面 / 移动 / 折叠三个入口，漏改一个不会报错。

---

## 附录 A：图标半像素偏移的判定与扫描

设容器边长为 `B`（`h-8` = 32px），图标 `size` 为 `S`，则单边留白是 `(B − S) / 2`。

- `B` 与 `S` **同为偶数** → 留白是整数 → 正确
- `B` 与 `S` **奇偶不同** → 留白是 `x.5` → 图标内容盒落在半像素上，2px 描边被反锯齿摊到相邻两列物理像素，视觉上既发虚又像偏了半格

跨全仓库核对容器与图标是否配对时，用这段脚本：

```bash
python3 - <<'EOF'
import re, pathlib
SCOPE = ["agent/components/chat", "components/home", "components/layout",
         "components/session", "components/studio/app-dev",
         "components/agent-board", "components/mobile", "pages"]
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

这三项照搬 Manus 原值会低于 WCAG AA 的 4.5:1。产品面向财务、法务这类长时间读文字的用户，这里不是观感取舍而是能不能读的问题，所以按对比度调整：

| 项目 | Manus 原值 | 原值实测 | 本规范取值 | 调整后 |
| --- | --- | --- | --- | --- |
| 浅色三级文字 | `#858481` | 3.52:1（侧栏底上 3.28:1） | `#6b6a66` | 5.12:1 |
| 深色三级文字 | `#7f7f7f` | 4.35:1 | `#8a8a8a` | 4.77:1 |
| 浅色语义色 | `#25ba3b` / `#efa201` / `#fb494f` | 在自身 8~12% 透明底上 2.25 / 1.85 / 2.95:1 | 调深 | 4.65 / 4.60 / 4.61:1 |
| 深色语义色 | `#5eb92d` / `#ffbf36` / `#eb4d4d` | 4.17~8.15:1（已达标） | 再提亮一档 | 5.05~7.84:1 |

语义色要调深，是因为它们要放在同色 8%~12% 的透明底上**当文字用**（状态标签、提示条）。合成之后底色很浅，文字必须够深。这组值是在实际构建产物上量出来的，不是估算。

链接色同理：Manus 的亮蓝 `#0081f2` 当文字只有 3.64:1，所以它自己另有一支 `--text-blue-dark #005fb3`（6.01:1）。本规范照搬这个分工，见 `--swf-link` / `--swf-link-text`。
