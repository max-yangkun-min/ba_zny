---
blade_builtin: true
blade_requires_config: sandbox_browser_mirror_enabled
name: browser
description: >
  沙盒内置浏览器——**所有网页任务的默认工具**：上网搜索、打开网站、浏览/操作
  公开网页，以及测试自己开发的 web 服务。通过 `chrome` 命令打开页面、点击、
  填表、用文本断言验证——用户在「浏览器」面板实时围观你的每一步操作。
  当用户要求"搜一下/打开某网站/在网上查、点、填"，或你写完 web 应用需要验证
  它真的能跑，或任务要求"打开看看/点一下试试/截个图"时，先读本 skill，然后在
  bash 里调用 `chrome ...`。仅当任务明确需要**用户本人的登录态/用户电脑上的
  浏览器**时才改用 `blade browser`（见 browser-control skill）。
---

# 沙盒浏览器（chrome）——网页任务的默认工具

`chrome` 驱动沙盒里的共享 Chrome——它和用户「浏览器」面板里看到的镜像是**同一台
浏览器**。你敲的每条命令（打开、点击、滚动）用户都实时可见，也可能随时伸手接管。
这是特性不是问题：搜索 → 打开 → 操作的全过程就该让用户围观。

会话隔离：这台 Chrome 按用户共享（登录态跨会话互通），但**标签页按会话分组**——
你只能看到、操作归属当前会话的 tab，其他并行会话的页面对你不可见、互不干扰。
每个会话标签上限 10 个，超限自动关最老的，不用自己管。

## 与 blade browser 的分工（别用错）

| | `chrome`（本 skill，**默认**） | `blade browser`（browser-control skill） |
|---|---|---|
| 操作对象 | 沙盒内置浏览器 | 用户电脑上的真实浏览器 |
| 登录态 | 沙盒自己的（按用户持久化） | 用户本人的 cookie/登录态 |
| 典型任务 | 搜索、打开/操作公开网页、测试自己写的 web 服务 | 帮用户在**他已登录**的网站上操作 |
| 前提 | 无（沙盒自带） | 用户安装并连接了浏览器插件 |

判断标准：默认一律用 `chrome`——搜索、公开网页、沙盒里跑的服务
（localhost:<端口>）都是它；**只有**任务明确依赖用户本人的登录态（内部系统、
用户账号下的数据）或用户指名"操作我的浏览器"时才用 `blade browser`。

## 像人一样操作页面——用户在实时围观（最重要的规则）

`click`/`fill`/`type` 自带演示动画：光点丝滑滑到目标、点击有涟漪、输入逐字打出。
用户看的就是这个过程——**在页面上怎么点、怎么输入，必须让用户看得见**。

- **搜索**：在页面的搜索框里 `fill` + `press Enter`（或 `click` 搜索按钮），
  **禁止**自己拼搜索结果 URL 直接 `goto`（如 `goto "https://.../search?q=xxx"`）；
- **打开结果/链接/进入子页面**（个人空间、详情页、下一步…）：**一律 `click`
  页面上的真实链接**，**禁止**任何时候（包括任务进行到一半、多步之后）
  用 `goto <目标页 url>` 抄近路直接跳转——这和拼搜索 URL 是同一类违规，
  用户会看到页面凭空跳走，完全看不到"点了哪里"；
- **`eval` 只用来读**（断言文本、数量、URL），**禁止**用 eval 设 value、
  触发 `.click()`、改 `location.href`——这些都绕过动画，用户看到页面"凭空变了"；
- `goto`/`new` 只用于**任务起点**（打开某个网站首页/用户给的具体网址），
  之后在站内的一切动作都通过页面 UI 完成；
- **只有点击选择器反复失败**（元素确实点不到，非"图省事"）才允许降级为
  eval/拼 URL，且要在回复里说明这一步是降级完成的；
- **logo/图标类链接没有可见文字**（`:has-text()` 找不到），**不要因此改用
  goto**——换用属性选择器定位，如 `a[href="/"]`、`.logo`、
  `a[aria-label*="首页"]`；先用「故障排查」里的可见元素探测命令列出真实
  可点元素，再从中选选择器。

**结果常开在新标签页**：很多站点（B站搜索、target=_blank 链接）把结果开到
新标签——`click`/`press` 的输出会提示 `↳ 已在新标签页打开: <标题> <url>`。
**只弹出一个新标签时会自动切过去**，后续命令不用手动加 `--url` 就默认作用
在这个新标签上（不再是原来那个）；同时弹出多个（意图不明确）才需要
`--url <子串>` 手动选。**不要在原 tab 上反复重试或改用 eval**——这是文档
更新前的真实事故根源：点进个人空间的链接开在新标签，后续在空间里的操作
因为没跟上 `--url` 打回了旧标签。

```bash
# ✅ 正确：用户能看到光点移动、打字、页面跳转的全过程
chrome new https://www.bilibili.com
chrome fill "input.nav-search-input" "胖龙"
chrome press "input.nav-search-input" Enter
chrome click "a:has-text('胖龙的个人空间')"

# ❌ 错误：直接空降结果页，用户什么都没看到
chrome goto "https://search.bilibili.com/all?keyword=胖龙"
chrome eval "document.querySelector('a[href*=space]').href"   # 然后 new 这个链接
```

## 命令一览

```
chrome new  [url]                新开标签页（新任务才开；开完后默认操作它）
chrome goto <url>                当前 tab 打开网址
chrome reload                    刷新当前 tab（操作失败先刷新，别急着开新窗口）
chrome click <选择器>            点击（css/text/xpath，playwright 选择器语法）
chrome fill  <选择器> <文本>     填表单（直接设值）
chrome type  <选择器> <文本>     逐字键入（触发每个 keydown）
chrome press [选择器] <键>       按键：Enter、Tab、Control+a ...
chrome text  [选择器]            取可见文本（默认 body）→ stdout
chrome html  [选择器]            取 HTML（默认整页）
chrome attr  <选择器> <属性>     取属性值
chrome eval  "<js>"              页面里执行 JS，返回值以 JSON 打印
chrome wait  <选择器>            等元素出现（默认超时 15s）
chrome screenshot [文件]         截图；--full 整页，--device iphone 手机效果
chrome tabs                      列标签页（序号/标题/url）
chrome close                     关标签页
```

通用选项：`--tab <序号>` / `--url <子串>` 选目标标签页（不指定=当前操作的 tab，
即上次操作过或刚 `new` 的那个）；`--timeout <ms>`。

## 标准工作流：开发 → 打开 → 冒烟测试

```bash
# 1. 起服务（后台）
cd /root/workspace/myapp && (npm run dev >/tmp/dev.log 2>&1 &)
sleep 2 && curl -sf http://localhost:3000 >/dev/null && echo up

# 2. 打开给用户看（面板 1 秒内出画面）
chrome new http://localhost:3000

# 3. 交互测试，断言从 stdout 读（文本确认，不截图）
chrome fill "#todo-input" "买牛奶"
chrome press "#todo-input" Enter
chrome text ".todo-list"            # 输出应包含「买牛奶」
chrome eval "document.querySelectorAll('.todo-item').length"   # 应为 1

# 4.（仅当用户要看效果 / 需确认视觉排版时）才截图，否则跳过
# chrome screenshot mobile.png --device iphone
```

断言技巧：`chrome text`/`eval` 的输出直接进你的判断；复杂断言用
`chrome eval "JSON.stringify({count: ..., title: ...})"` 一次取多个值。

## ⚠️ 默认不截图——用文本确认页面状态

**你看不到镜像面板（那是给用户实时围观的），但不要用截图当眼睛。** 确认"页面
开对没""搜到没""标题/内容对不对"一律用 `chrome text` / `chrome eval` 读文字——
更省、更准、不产生文件。复杂任务几十上百步，每步截图会堆出上百张图、污染工作
空间、烧掉大量 token。

```bash
chrome eval "document.title"                       # 页面开对没：看标题
chrome text "h1"                                     # 搜到没：读结果标题
chrome eval "location.href"                          # 跳转对没：看当前 URL
chrome eval "document.querySelectorAll('.item').length"  # 数量对没
```

**只有以下情况才截图**（都是"必须看视觉"的场景，且用户会真的去看图）：
- 用户**明确要求**"截个图 / 给我看看效果 / 出个图"；
- 要确认**视觉排版**（样式错乱、图片显示、响应式布局），文字读不出来的；
- 手机视口效果：`chrome screenshot x.png --device iphone`。

即：文本能确认的，绝不截图。

## 禁则（每条都有真实原因）

0. **不要绕过页面 UI 操作**（拼搜索 URL、eval 设值/触发点击/跳转）——动画演示
   是产品核心体验，规则见上方「像人一样操作页面」，这是本 skill 第一优先级。
1. **不要自己 launch 私有浏览器**（python playwright 的 `launch()` 等）——
   用户在面板里看不见你在干什么，违背"实时围观"的产品契约。
   唯一例外：`chrome screenshot --fresh <文件> --goto <url>` 批量截图，
   它用一次性私有实例、不碰共享 Chrome。
2. **不要对共享 tab 设视口**（`--viewport` 或 eval 里改窗口尺寸）——会踩
   镜像面板的视口，自愈机制会把它抢回来，画面闪一下且你的设置失效。
   手机效果用 `--device` 截图，它走独立 CDP 覆盖、截完即清。
3. **标签页策略**：打开**新网站/新任务**用 `chrome new <url>`（保留用户正在看的
   页面，别用 goto 把人家覆盖掉）；**同一站点内**的跳转、刷新、重试用 `chrome goto`
   / `chrome reload`。**一步操作失败时，先 `chrome reload` 刷新当前页再重试，
   不要再 `chrome new` 叠开一个新窗口**——叠出来的空白页既污染标签栏，也让用户
   看不懂你在操作哪个页面。刚 `new` 出来的 tab 会自动成为"当前 tab"，后续不带
   `--tab/--url` 的命令都默认落在它上面；要操作别的已开 tab 才用 `--url <子串>`
   / `--tab <序号>` 显式选。标签有上限，超限自动关最老的，不用自己管。
   **用完即关**：一个标签的信息已经读取/提取完、后续不会再用它了，就顺手
   `chrome close --tab <序号>`（或切到它再 `chrome close`）关掉——尤其是多主题
   调研（例如搜完"北京景点"、正文已 `chrome text` 读到手，这个搜索结果页和点开
   的文章页就没用了）。每台 Chrome 的每个标签都是一个真实渲染进程，堆十几个
   会明显占内存、拖慢镜像画面和后续操作。原则：**同时开着的标签只保留当前真正
   在用的那几个**，查一个主题→提取信息→关掉它的标签，再查下一个；别把所有搜索
   结果页和参考文章一直开着攒到上限。
4. **Chrome 连不上时不要自己想办法拉起**。`chrome` 会自动请求 browserd 预热；
   仍失败说明浏览器镜像功能未开启，报告即可，不要 pip install / 下载浏览器。

## 故障排查

- `连不上 Chrome ... browserd 预热失败` → 浏览器镜像功能未开启（browserd
  没在跑），这是环境配置问题，如实告知用户即可；
- 点击/填表超时 → 别急着换选择器猜。现代站点常保留隐藏的旧版结构（元素在
  DOM 里但宽高为 0，如百度新版首页的 `#kw`），选择器"存在"却永远不可操作。
  一条命令探出**真正可见**的输入框再下手：
  ```bash
  chrome eval "JSON.stringify([...document.querySelectorAll('input,textarea,button')].filter(e=>{const r=e.getBoundingClientRect();return r.width>40&&r.height>10}).map(e=>({tag:e.tagName,id:e.id,name:e.name,text:(e.value||e.textContent||'').slice(0,20)})))"
  ```
  报错里若带 `waiting for element to be visible`，就是这种情况；
- 页面空白 → dev server 可能没起来：`curl -sf http://localhost:<端口>` 先验活。
