---
blade_builtin: true
name: sandbox-browser
description: >
  沙盒内置浏览器——**所有网页任务的默认工具**：上网搜索、打开网站、浏览/操作
  公开网页，以及测试自己开发的 web 服务。通过 `chrome` 命令打开页面、点击、
  填表、用文本断言验证——用户在「浏览器」面板实时围观你的每一步操作。
  当用户要求"搜一下/打开某网站/在网上查、点、填"，或你写完 web 应用需要验证
  它真的能跑，或任务要求"打开看看/点一下试试/截个图"时，先读本 skill，然后在
  bash 里调用 `chrome ...`。仅当任务明确需要**用户本人的登录态/用户电脑上的
  浏览器**时才改用 `blade browser`（见 user-browser skill）。
---

# 沙盒浏览器（chrome）——网页任务的默认工具

`chrome` 驱动沙盒里的共享 Chrome——它和用户「浏览器」面板里看到的镜像是**同一台
浏览器**。你敲的每条命令（打开、点击、滚动）用户都实时可见，也可能随时伸手接管。
这是特性不是问题：搜索 → 打开 → 操作的全过程就该让用户围观。

会话隔离：这台 Chrome 按用户共享（登录态跨会话互通），但**标签页按会话分组**——
你只能看到、操作归属当前会话的 tab，其他并行会话的页面对你不可见、互不干扰。
每个会话标签上限 5 个，超限自动关最久没用的（不是最老的——你一直在看/操作的标签不会被误关），不用自己管。

## 与 blade browser 的分工（别用错）

| | `chrome`（本 skill，**默认**） | `blade browser`（user-browser skill） |
|---|---|---|
| 操作对象 | 沙盒内置浏览器 | 用户电脑上的真实浏览器 |
| 登录态 | 沙盒自己的（按用户持久化） | 用户本人的 cookie/登录态 |
| 典型任务 | 搜索、打开/操作公开网页、测试自己写的 web 服务 | 帮用户在**他已登录**的网站上操作 |
| 前提 | 无（沙盒自带） | 用户安装并连接了浏览器插件 |

判断标准：默认一律用 `chrome`——搜索、公开网页、沙盒里跑的服务
（localhost:<端口>）都是它；**只有**任务明确依赖用户本人的登录态（内部系统、
用户账号下的数据）或用户指名"操作我的浏览器"时才用 `blade browser`。

## 核心原则一：闭环操作，每一步都落在页面的真实状态上

网页千变万化——弹窗、登录墙、联想下拉、就地展开、多站同名……你不可能背下所有
状况的处理规则，文档也列不完。**唯一通用的办法是像真人那样闭环操作，而不是按
假设一条条把命令发出去**：

> **感知 → 操作 → 核对 → 适应**

1. **操作前先感知真实状态**：这一步要点/要填的元素此刻真的可点吗？有没有弹窗、
   遮罩、登录墙挡着？输入框会不会弹联想？先 `chrome text`/`chrome eval` 读页面
   （探可见元素、读关键文字），**文字判断不了的视觉状况再截一张图看一眼**（见
   「感知手段」）。
2. **操作**（`click`/`fill`/`press`…）。
3. **操作后必核对"结果 == 意图"**：值真提交进去了吗（`chrome attr <sel> value`）？
   该出现的内容出现了吗（`chrome text`）？结果是就地展开、开了新标签、还是页面跳转？
4. **不一致就先适应再继续**：搞清为什么（被挡住？要先从下拉里选一项？结果类型和
   预期不同？），处理掉，**再**走下一步——绝不按剧本硬走，也不对同一步反复重试。

**这条覆盖一切页面状况，包括你和本文档都没预设的。** 下面四个只是"怎么应用闭环"的
**例子**，不是穷举清单——遇到没见过的情况，回到"感知→核对→适应"自己判断：

- **有东西挡着 → 先清障，别跳过、别硬闯**：目标可能被登录弹窗/广告/consent 遮罩挡住，
  也常被**上一步自己带出的浮层**挡住——填日期弹出的日历、填框弹出的联想列表、点按钮弹出的
  登录框，都会盖住旁边的按钮。**核心信号：`click` 超时，或报错里出现
  `intercepts pointer events`（"被 … 遮挡"）——这不是选择器找错了，是目标被浮层盖住了。**
  这时**别换选择器猜、更别无视浮层去点下一个元素**（那样要么点空死锁，要么带着未处理的
  弹窗往下走导致状态错乱）。先把浮层清掉再操作：找 `×`/关闭/取消/跳过/稍后再说/
  `[aria-label*=close]`/role=dialog 的关闭键，或 `press <框> Escape`、或点页面空白处让它失焦。
  关不掉的登录墙（如必须登录才能预订）就**停下来如实告诉用户**，不要假装绕过继续点。
- **联想/自动补全 → 必须选中**：往搜索/车站/城市/地址框 `fill` 后弹出建议列表时，
  **别以为打进去就生效**——点中目标项，或 `press <sel> ArrowDown` 再 `press <sel> Enter`，
  然后核对框里真正提交的值（"上海"这种一名多站的，尤其要确认选的是"上海虹桥"还是
  "上海南"，否则下一步会卡住）。
- **点击结果不一定开新标签**：点按钮/链接可能开新标签、可能同页跳转、也可能**就地
  展开或弹层**（如车次列表点「订」是就地展开出座位选项，不开新标签）。点完读一下页面
  看**实际**发生了什么，据此继续——别默认一定开新标签而干等/反复找新标签。
- **在弹窗/展开区里读内容**：要读某个弹窗/面板里的信息，直接 `chrome text "<该容器的
  选择器>"` 读它的 DOM，不必也不该靠滚动整页。
- **页面弹 JS 对话框（confirm/alert）→ 默认已安全取消，看内容再定**：页面弹的原生确认框
  （如"确定要重置数据吗？所有已填写内容将被清除"）会被 chrome-cli **默认取消**（不卡死驱动、
  不误触发删除/重置），命令输出会带回它的原文（`↳ 页面弹出对话框(…)：…`）。**有后果的**
  （删除/重置/清空/离开页面）**先把内容告诉用户、由用户决定**；用户确认要做，才对触发它的
  那个操作**加 `--confirm` 重试**来接受（如 `chrome click "重置按钮" --confirm`）。纯提示性
  的 `alert` 无所谓，已自动应答、继续即可。

## 核心原则二：像人一样可见地操作页面——用户在实时围观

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
chrome select <选择器> --option <文本>  选中原生 <select> 的选项（按可见文本，
                                  一次选中；原生 <select> 一律用它，不要用
                                  click+方向键数第几个——慢、容易数错，镜像
                                  面板里也看不见原生弹出层里发生了什么）
chrome press [选择器] <键>       按键：Enter、Tab、Control+a ...
chrome text  [选择器]            取可见文本（默认 body）→ stdout
chrome html  [选择器]            取 HTML（默认整页，含 Web Component 内部结构）
chrome attr  <选择器> <属性>     取属性值
chrome eval  "<js>"              页面里执行 JS，返回值以 JSON 打印
chrome wait  <选择器>            等元素出现（默认超时 15s）
chrome screenshot [文件]         截图；--full 整页，--device iphone 手机效果
chrome record start [文件]       开始录屏（录你操作的过程，给用户回看）
chrome record stop               结束录屏，返回文件路径与大小
chrome record status             看当前是否在录
chrome hover <选择器>            悬停（要悬停才展开的菜单）
chrome upload <选择器> <文件...>  传文件（目标是 <input type=file>，可多选）
chrome download <选择器> [文件]   点一下并接住下载，存到你指定的路径
chrome back | forward            后退 / 前进
chrome tabs                      列标签页（序号/标题/url）
chrome close                     关标签页
```

通用选项：`--tab <序号>` / `--url <子串>` 选目标标签页（不指定=当前操作的 tab，
即上次操作过或刚 `new` 的那个）；`--timeout <ms>`；`--confirm`（本条操作若触发 JS
确认框就**接受**它，默认是安全取消——只在用户已确认要执行该操作时才加）。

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

## 录屏：把测试过程留给用户回看

**录屏是给用户看的，不是给你看的**——你读不了视频，判断页面状态照旧用
`chrome text` / `chrome eval`。它解决的是另一个问题：用户凭什么相信你说的"测试通过"。
一段 30 秒的录屏比一段文字结论有说服力得多。

**该录的时候：** 按功能清单做验收测试、复现用户报的 bug、用户说"给我看看你是怎么测的"。
**不用录的时候：** 上网搜资料、读网页取信息、单纯打开页面给用户看——这些录了没人看。

```bash
chrome record start docs/测试/录屏/用例3-新增客户.mp4
chrome click "新增客户"                    # 你的每一步操作都被录进去
chrome fill "#name" "示例公司"
chrome click "保存"
chrome text ".customer-list"               # 判断照旧读文本
chrome record stop                         # → 返回文件路径与大小
```

几条要点：

- **一条用例录一段**。用户想验证的是"第 3 项功能到底通没通"，他要的是那 30 秒，
  不是整轮 20 分钟的长片。分开录，文件小，还能在测试报告里挂到对应条目旁边。
- **放哪里、叫什么名字由你定**，但记住用户要能找到它：别放隐藏目录（`.` 开头），
  也**别放进已被 git 跟踪的目录**——视频进了版本库就永久删不掉了。放在测试报告
  旁边、在报告里写上相对路径，用户点开就能播。
- **测完记得 `stop`**。忘了也不会失控（最长录 10 分钟、连续 60 秒没有画面变化就
  自动结束），但自动结束的那一段可能少录了后半截。
- 录的是**浏览器当前显示的那个标签**，你切标签它跟着切，不用管。
- 用户有没有打开「浏览器」面板都不影响录制。

## 感知手段：文本优先，看不清时截图看一眼（复用路径 + 看完即删）

**你看不到镜像面板（那是给用户实时围观的）。** 闭环里的"感知"和"核对"**优先用
`chrome text` / `chrome eval` 读文字/DOM**——省 token、精确、不产生文件。
"开对没 / 搜到没 / 值提交没 / 数量对没 / 跳转对没"都读文字：

```bash
chrome eval "document.title"                       # 页面开对没
chrome text "h1"                                     # 搜到没：读结果标题
chrome eval "location.href"                          # 跳转对没：看当前 URL
chrome attr "#kw" value                               # 值提交没：读输入框当前值
chrome eval "document.querySelectorAll('.item').length"  # 数量对没
```

**遇到"文字读不出的视觉状况"或"DOM 抠不动"就大方截图看一眼**，别硬扛：
- 视觉状况：有没有弹窗/遮罩挡着、下拉长什么样、点完就地展开了什么、样式排版/图片是否
  正常、手机布局；
- **操作卡住时更要截**——点击超时/`intercepts`、选择器反复抠不中（`querySelector` 返回
  null、class 名一直猜不对、同一个按钮探测好几遍）、行为和预期不符。**别在 DOM 里死抠三四
  遍选择器**（那样又慢又常错），截一张看清真实布局，往往一眼就知道该点哪、被什么挡着。

截图**不只是"看"，更是"接下来怎么点"的依据**（见下「看完图就按看到的操作」）：

```bash
chrome screenshot /tmp/look.png     # 固定复用这一个路径，别每次换文件名
# → 用文件读取工具打开 /tmp/look.png 看清情况，判断下一步怎么操作
rm -f /tmp/look.png                 # 看完立刻删，判断已进你脑子里，图不用留
```

**纪律**（避免几百张临时图污染工作空间、烧 token）：
- **复用同一个临时路径**（如 `/tmp/look.png`），下次截图直接覆盖；
- **看完立刻 `rm` 删掉**；
- **能一条 `text`/`eval` 读文字确认的（开对没/值提交没/数量对没），就别截图**——
  截图是给"视觉状况"和"卡住/抠不动"用的，不是用来代替简单的文字核对；
- 手机视口效果：`chrome screenshot /tmp/look.png --device iphone`（同样看完即删）。

例外：用户**明确要**"给我看看效果 / 出个图"的**交付截图**，另存到工作区正常
文件名（如 `docs/xxx.png`），那是给用户看的成果，不适用上面的"看完即删"。

### 看完图就按"看到的"操作——优先按可见文字点，别回头猜 class

截图看清了目标在哪，就**直接照它可见的样子去点**，别再退回 DOM 里猜 `.btn-show` 这种
class（动态站点的 class 常是生成的、不稳定，猜一遍错一遍就是在浪费时间）。

`chrome click` 收的是 **Playwright 选择器**，能直接**按可见文字**点，这对"订/抢/预订/提交"
这类按钮、表格里每行一个的按钮最好使：

```bash
chrome click "text=订"                              # 按可见文字点（第一个匹配）
chrome click "tr:has-text('G1377') >> text=订"      # 多行同名时：先锁含 G1377 的行，再点行内"订"
chrome click "li:has-text('G1377') >> text=抢票"     # 容器不是 tr 时换成实际的行容器
```

`text=` / `:has-text()` / `>>` 链式选择都能用。**同名按钮多**时先
`chrome eval "[...document.querySelectorAll('button,a')].filter(e=>/订|抢/.test(e.textContent)).length"`
数一下、或用行容器把范围锁死，避免点错行；点完照例核对结果（开了新标签？就地展开？跳登录？）。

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
   / `--tab <序号>` 显式选。**每会话标签上限 5 个，超限自动关最久没用的，不用自己
   逐个清理**——放心开新标签，攒到上限时最久没看/没操作的那个会被自动挤掉（你正在
   用的不会被误关），既控住内存/卡顿，又不用你手动 `chrome close`（手动关光当前标签
   再开新的，反而容易让镜像面板的自动跟随跳不准）。
4. **Chrome 连不上时不要自己想办法拉起**。`chrome` 会自动请求 browserd 预热；
   仍失败说明浏览器镜像功能未开启，报告即可，不要 pip install / 下载浏览器。

## 故障排查

- `连不上 Chrome ... browserd 预热失败` → 浏览器镜像功能未开启（browserd
  没在跑），这是环境配置问题，如实告知用户即可；
- 点击/填表超时 → 别急着换选择器猜，先看报错里的线索分清两种原因：
  - 带 `intercepts pointer events`（"被 … 遮挡"）→ **元素在、但被浮层盖住了**：多半是
    上一步带出的日历/联想/登录浮层还开着。**先清浮层再点**（`press Escape`、点空白、关闭键），
    别换选择器、别跳过（见「核心原则一」的清障）。
  - 元素一直不可见（几秒内报"在 ...ms 内一直不可见"）→ 元素隐藏/宽高为 0：现代站点常保留
    隐藏的旧版结构（如百度新版首页的 `#kw`），选择器"存在"却永远不可操作，`click`/`fill`
    会在 2.5 秒左右自动快速失败而不是死等，报错里已经带好探测命令，照着跑一条就能找到
    **真正可见**的输入框再下手：
    ```bash
    chrome eval "JSON.stringify([...document.querySelectorAll('input,textarea,button')].filter(e=>{const r=e.getBoundingClientRect();return r.width>40&&r.height>10}).map(e=>({tag:e.tagName,id:e.id,name:e.name,text:(e.value||e.textContent||'').slice(0,20)})))"
    ```
- 原生日期/时间输入框（`<input type="date/month/week/time/datetime-local">`）→ `fill` 会自动
  走整体赋值（不再逐字敲，避免"先写错再纠正"），但只认 **ISO 格式**：`date` 用
  `YYYY-MM-DD`（如 `2026-08-10`），`month` 用 `YYYY-MM`，`time` 用 `HH:MM`，`datetime-local`
  用 `YYYY-MM-DDTHH:MM`——传其他格式（如 `2026/08/10`）会报 `Malformed value`，看到这个报错
  换成 ISO 格式重试即可，不是控件坏了。
- 页面空白 → dev server 可能没起来：`curl -sf http://localhost:<端口>` 先验活。
- 自定义元素（Web Component / Shadow DOM，如 `<blade-chat>`、SDK 提供的聊天输入框）
  **填不进去** → 几乎都是选择器写错了，不是能力不支持：
  - `chrome html` 会把 open shadow root 按 `<template shadowrootmode="open">` 一并输出，
    组件内部结构照样看得到——照里面那个真实的 `input`/`textarea` 写选择器就行；
  - `click`/`fill`/`type`/`press`/`attr` 的 CSS 选择器**自动穿透** open shadow root，
    不需要先取 shadowRoot、也不用写什么特殊语法：`chrome fill "#inner" "你好"` 直接就进去了；
  - **不要用 `chrome eval` 手动给 `value` 赋值再派发 `input` 事件**——那绕过了组件自己的
    输入通道，进不去内部状态，正是"看起来填了却没生效"的成因；
  - 填完用 `chrome attr <选择器> value` 核对值真的进去了，再按 Enter 或点发送。
