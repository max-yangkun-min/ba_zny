---
blade_builtin: true
name: user-browser
description: >
  控制用户浏览器页面的操作手册：通过 `blade browser` 命令操作用户浏览器中
  绑定到当前会话的网页（打开、读取、点击、输入、滚动、截图）。
  当用户要求"帮我操作我的浏览器/这个网页"、"在某网站上帮我查/填/点"、
  "打开某网页操作一下"、"看看我浏览器里这个页面"，或任务需要在用户登录态的
  网站上执行操作（用户已有 cookie/登录态的内部系统、网页表单）时，先读本 skill，
  然后在 bash 里调用 `blade browser ...`。前提：用户安装并连接了 Blade 浏览器插件。
---

# 浏览器插件（blade browser）

通过用户安装的 Blade 浏览器插件，控制用户浏览器中**绑定到当前会话**的页面。
操作发生在用户自己的浏览器里，带用户登录态——适合操作用户已登录的网站。

## 前提与绑定模型

- 用户需安装 Blade 浏览器插件并用 API key 连接（插件在 Blade 设置页「设备与连接」区域下载）
- 当前会话同一时刻只控制**一个**页面，两种绑定方式：
  1. 你执行 `blade browser open <url>` 打开新页面，自动绑定本会话
  2. 用户在插件 popup 中手动把某个页面"交给"本会话
- 用户随时可以点击页面上的「停止智能体控制」按钮收回控制权，此时命令会失败
  （提示"用户已停止"），**应尊重用户决定，不要反复重试**

## 命令一览

```
blade browser status                   # 插件是否在线、当前绑定的页面
blade browser open <url> [--new]       # 开新页面并绑定到本会话；同 URL 已绑定时默认复用
blade browser navigate <url>           # 已绑定页面跳转
blade browser read [--filter all] [--max-chars N] [--iframe frame_18] [--ref ref_12]   # 读页面结构
blade browser screenshot [-o path] [--include-control-ui]     # 截图存为 PNG 文件，默认隐藏控制层
blade browser click --ref ref_12       # 点击元素；坐标点击必须带目标文本，截图坐标还要显式声明来源
blade browser drag --from-x 100 --from-y 200 --to-x 100 --to-y 320  # 坐标拖拽，viewport CSS pixel
blade browser intent --clear           # 任务结束时清空虚拟鼠标旁的意图气泡
blade browser select --ref ref_12 --option "每天"     # 选择下拉框/组合框选项（或 --value / --index）
blade browser fill --ref ref_12 --text "..." [--append]   # 填写输入框并验证当前文本
blade browser clear --ref ref_12      # 清空输入框并验证为空
blade browser upload --ref ref_12 --path "/path/to/file"   # 给 input[type=file] 设置文件，不操作系统文件框
blade browser choose --ref ref_20      # 选择单选、复选、卡片或 ARIA 选项（也可 --option 文本）
blade browser type --ref ref_12 --text "..." [--clear]   # 输入文字
blade browser key <按键>               # Enter / Tab / Escape / ArrowDown / Home / End / PageUp 等
blade browser scroll [--ref ref_12 | --dy 300]      # 滚动到元素或按像素滚动
blade browser wait <秒数>              # 等待页面加载（≤30 秒）
```

## 参数边界速查

- 全局硬约束：
  - 除 `open <url>`、`navigate <url>`、`key <按键>`、`wait <秒数>` 外，普通动作参数必须使用显式 flag；不要把 ref、文本、路径当作位置参数传入。
  - ref 参数必须写成 `--ref ref_12` 或 `--ref frame_18:ref_3`。禁止 `blade browser click ref_12`、`blade browser click "ref_12"`、`blade browser click [ref_12]`。
  - 从 `read` 输出复制 ref 时去掉方括号；`[ref_12]` 只是展示标记，不是参数值。
  - 如果 CLI 返回 `unknown command "ref_..."`、`unknown flag` 或参数缺失，不要转去查 skill 或反复试错；按本节“常见错误命令形态”的正确写法立即重试一次。
- `status`：无参数。
- `open <url>`：必须传 1 个 URL；打开新页面并绑定当前会话。
  - 同一 URL 已绑定时默认不重新打开；确实需要新开页面才加 `--new`。
- `navigate <url>`：必须传 1 个 URL；只作用于已绑定页面。
- `read`：
  - 可选 `--filter interactive|all`，默认 `interactive`。
  - 可选 `--max-chars N`。
  - 可选 `--iframe frame_<id>`，只读取指定 iframe。
  - 可选 `--ref ref_12` 或 `--ref frame_18:ref_3`，只读取指定元素子树。
- `screenshot`：
  - 保存路径只能用 `--output <path>` 或 `-o <path>`。
  - 不支持 `--file`。
  - 默认隐藏 Blade 控制层（虚拟鼠标、意图气泡、停止按钮、发光边框），避免污染业务截图；需要展示操作过程时才用 `--include-control-ui`。
  - 扩展已把截图压到"显示尺寸"（最长边 ≤ 1280、viewport CSS 空间），Read 工具看到的就是这个尺寸、不会再二次缩放；输出会包含该显示尺寸、viewport 尺寸和坐标空间。你直接读图上像素坐标即可，无需自己换算。
- `click`：
  - 优先用 `--ref <ref>`。
  - 正确格式只能是 `blade browser click --ref ref_12`；禁止写成 `blade browser click ref_12`。
  - `--x <x> --y <y>` 只允许作为最后降级：当前页面没有稳定 ref、无法通过 `key`/`choose`/`select`/`fill` 完成、且有目标描述和 hit-test 匹配证据时才使用。
  - 坐标点击默认必须加 `--expect-text "<目标文字>"`；如果点击前命中元素不包含该文字，插件会拒绝点击，避免误点相邻模板、导航或菜单项。
  - 只有确实没有可描述目标、且风险可接受时，才显式加 `--allow-unknown-target` 绕过目标文本要求；不要把它用于按钮、菜单、卡片、验证码复选框等有可见语义的目标。
  - 裸 `--x/--y` 始终是 viewport CSS pixel，适用于 `read` 输出的 `rect`、`drop_before_point` 等坐标，不受最近截图状态影响。
  - 如果 x/y 来自截图，直接读取图上像素坐标，并显式加 `--screenshot-coordinates`；CLI 会用最近截图元数据换算成 viewport 坐标，不要自己心算。`--from-image-width/height` 仅用于手动覆盖截图显示尺寸。
  - 坐标点击返回命中元素摘要；如果命中元素不是目标文本或目标区域，立刻停止复用该坐标，重新 `read` 或重新截图。
  - 同一目标坐标失败最多 2 次；之后必须 fresh `read`/重新截图或换 ref、键盘、drag 等策略。
  - 不能只提供一个坐标。
- `drag`：
  - 只支持坐标拖动：必须同时提供 `--from-x --from-y --to-x --to-y`。
  - 坐标是 viewport CSS pixel，和 `read` 输出的 `rect`、`drop_before_point`、`drop_after_point` 同一坐标系。
  - `drag` 不接受 `--from-ref`、`--to-ref`、`--item-ref`、`--before-ref`、`--after-ref` 或 `--handle-ref`。如果需要按 ref 操作，先 `read`，从 `sortable_summary`/元素 `rect` 提取起点和终点坐标，再传坐标。
  - 排序控件使用方式：起点取被拖动 item 的左侧文本/handle 安全点，终点取目标 item 的 `drop_before_point` 或 `drop_after_point`，不要取按钮坐标，也不要拖到最后一项外部空白处。
  - drag 命令成功只表示已发送拖拽事件，不表示业务排序已变化；拖动后必须 fresh `read` 验证 `sortable_summary` 或业务状态变化。
- `--description`：
  - 通过 Bash 工具执行 `blade browser ...` 时，Bash 工具的 `description` 字段会自动注入为浏览器意图；命令里通常不要再手写 `--description`，否则旧运行环境会出现重复 flag。
  - 只有在用户手动终端执行、或确实需要覆盖 Bash description 时，才显式写 `--description "..."`。
  - 浏览器会在虚拟鼠标旁持续显示最近意图；任务结束或释放控制前用 `blade browser intent --clear` 清空。
- `select`：
  - 必须提供 `--ref <ref>`。
  - `--option <文本>`、`--value <值>`、`--index <序号>` 必须且只能提供一个。
  - `--index` 只属于 `select`，用于下拉框/组合框候选序号。
  - Autocomplete/Combobox 也优先用 `select --ref <autocomplete-ref> --option "<候选文本>"`；不要用坐标点候选项。
- `fill`：
  - 必须提供 `--ref <ref>` 和 `--text <文本>`。
  - 可选 `--append`；不加时默认清空后填写。
- `clear`：
  - 必须提供 `--ref <ref>`。
  - 用于清空输入框、触发表单必填校验，优先于绕路使用 `type --clear`。
- `upload`：
  - 必须提供 `--ref <file-input-ref>` 和 `--path <本地文件路径>`。
  - `--path` 是浏览器/Chrome 所在机器可访问的宿主机路径，不是 agent 沙盒路径；用户给 Windows 路径时原样传递，不要转换成 Linux 路径。
  - 只操作网页内 `input[type=file]`，不操作系统原生文件选择框。
  - 路径必须是用户明确提供的单个本地文件；不要传目录、通配符、敏感路径或猜测路径。
- `choose`：
  - 至少提供 `--ref <ref>` 或 `--option <文本>`。
  - `--ref <选项ref>` 表示直接选择该选项；只有当 `read` 明确显示这个 ref 本身就是 radio、checkbox、option、卡片项、星级项或可选 label 时才这样用。
  - `--option <文本>` 表示在当前可见选项中按文本选择。
  - `--ref <容器ref> --option <文本>` 表示在局部容器内按文本选择。
  - 如果只是知道容器 ref，例如 radiogroup/listbox/form/dialog，必须同时传 `--option <文本>`；不要对容器裸用 `choose --ref`。
  - 如果 `read` 摘要行明确给出 `recommended_action="click"`，例如树节点 checkbox、穿梭框条目、级联/下拉可见候选项，按推荐动作使用 `click --ref <ref>`，再 fresh `read` 验证；不要为了“选择”这个词强行改成 `choose`。
  - 当前不支持 `--index`。
- `type`：
  - 必须提供 `--text <文本>`。
  - 可选 `--ref <ref>`；不传时输入到当前聚焦元素。
  - 可选 `--clear`。
  - 优先用 `fill`；`type` 主要作为低层兜底。
  - **输入落点 = 当前光标/聚焦处**，不是在 ref 里猜哪个节点。复杂/自研富文本编辑器（飞书、语雀、Notion 等）标准序列是**先 `click` 正文落光标，再 `type`**，光标在哪就输到哪。
  - `type --ref` 带**聚焦位置守卫**：若当前焦点落在目标区之外（如想输正文却聚焦在标题），返回 `focus_target_mismatch` 而非静默写错位置——此时先 `click` 目标位置再重试。
- `key <按键>`：必须传 1 个按键，例如 `Enter`、`Escape`、`ArrowDown`。
- `scroll`：
  - 可选 `--ref <ref>` 滚动到元素。
  - 可选 `--dy <像素>` 按像素滚动，默认 300，负数向上。
- `wait <秒数>`：必须传秒数，最多 30 秒。

## 常见错误命令形态

- `click` 不接受 positional ref：不要写 `blade browser click ref_10`，必须写 `blade browser click --ref ref_10`。
- `read` 不接受 positional ref：不要写 `blade browser read ref_10`，必须写 `blade browser read --ref ref_10`。
- `choose` 不接受空选项：不要写 `blade browser choose --ref <容器ref>` 期望它猜选项；如果 ref 是容器，必须写 `blade browser choose --ref <容器ref> --option "高风险"`。
- 不存在 `blade browser input`。填写输入框用 `blade browser fill --ref ref_12 --text "..."`；需要真实逐字输入时用 `blade browser type --ref ref_12 --text "..."`。
- `key` 的按键是位置参数，不是 flag：用 `blade browser key Enter`，不要用 `blade browser key --key Enter`。
- `upload` 使用 `--path`，不是 `--file`：用 `blade browser upload --ref ref_12 --path "C:\work\blade agent\test.txt"`。
- ref 只写 `ref_38` 或 `frame_1:ref_2`，不要写成 `[ref_38]`；方括号属于 read 输出标记，不是 ref 字符串的一部分。
- `drag` 返回“已发送拖拽事件”后，如果 fresh `read` 的 `sortable_summary` 没变，就说明拖拽没有被组件接受，不要把任务标为完成。

### 参数错误后的固定恢复动作

- `unknown command "ref_..."`：把位置参数 ref 改成 `--ref ref_...`，只重试一次。
- `unknown flag: --file`：把 `--file` 改成 `--path`，不要点击上传按钮。
- `unknown flag: --key`：改成 `blade browser key Enter` 这类位置参数。
- `choose` 返回 `option_not_found`：先 fresh `read`，确认目标选项当前可见；如果 ref 来自 `tree_summary`、`transfer_summary` 或 `visible_option_summary` 且摘要推荐 `recommended_action="click"`，下一步固定改用 `click --ref <选项ref>`；如果只有容器 ref，使用 `choose --ref <容器ref> --option "<文本>"`。
- 同一条命令的同一种参数错误最多修正一次；仍失败就重新 `read` 获取最新可用 ref 和选项，不要连续猜不同旧格式。

## 标准操作循环

**每次操作后都要重新感知**——页面是动态的，操作可能改变一切：

```bash
# 1. 确认插件在线和绑定状态
blade browser status

# 2. 打开页面（或用户已手动指派则跳过）
blade browser open "https://example.com"

# 3. 感知：读结构（首选，token 便宜）或截图（看布局/视觉确认时用）
blade browser read
blade browser screenshot   # 然后用 Read 工具查看输出的 PNG 文件

# 4. 操作：用 read 输出中的 ref 引用元素
blade browser click --ref ref_12
blade browser select --ref ref_14 --option "每天"
blade browser fill --ref ref_8 --text "搜索关键词"
blade browser clear --ref ref_8
blade browser choose --option "现代设计风"
blade browser wait 1
blade browser read       # 确认文字真的进入输入框
blade browser key Enter

# 5. 等待 + 再感知，确认操作生效
blade browser wait 2
blade browser read
```

不要把多个 `blade browser` 命令用 `&&` 串在一起。每个浏览器动作都应单独执行，观察输出后再决定下一步；这样可以避免页面状态变化后继续执行过时 ref。

## 多任务页面执行协议

当用户一次给出多个浏览器任务（例如 1、2、3、4、5 连续操作同一个后台页面）时，必须把它当成一个有状态流程，而不是每轮都重新规划：

- 开始前列出内部 checklist：每个子任务的目标、预期页面证据和完成条件。
- 每个子任务完成后，用 fresh `read` 或已实际查看的截图确认业务状态，再记录 checkpoint，例如：`T1 done: 已筛选销售部 2024 入职员工，并确认第一行详情为张三`。
- 后续步骤不得重做已 checkpoint 的任务。即使页面状态不清楚，也先用 `status`、全量 `read` 或 `screenshot` 恢复当前状态，不要重新 `open` 或从任务一开始。
- `click`、`fill`、`select`、`choose` 返回成功只说明低层动作已执行，不等于业务任务完成；必须用表格摘要、弹窗字段、错误提示、筛选条件或可见状态验证。
- 如果当前 read 结果和已完成 checkpoint 冲突，先认为页面感知可能有噪声或 ref 过期；重新全量 `read`，必要时截图并实际查看图片，再决定是否补救。
- 如果确认某个子任务失败，只补救该子任务的最小必要步骤，不重置整页，也不重新执行已经完成的前序任务。
- 如果某个子任务因控件能力边界、页面缺少可读语义或用户收回控制而不可完成，明确说明：失败原因、已尝试动作、当前页面状态、是否需要人工确认。然后标记该子任务未完成或能力边界，继续执行后续互不依赖的子任务；不要卡在同一个控件上无限重试。

## 动作优先级

- 填文本：优先 `fill`，因为它会返回当前文本摘要；`type` 只作为低层兜底。
- 选下拉框/组合框：优先 `select`。
- 选单选、复选、卡片和网页内可见选项：优先 `choose`。
- 普通按钮、链接和菜单：用 `click`。
- 快捷键、提交当前聚焦输入框、特殊键盘操作：用 `key`。
- 坐标点击只在 read/screenshot 都无法给出稳定 ref 时使用；复杂控件（Tree、Drawer、Slider、Upload）不得一上来用坐标。

## 感知方式怎么选

- `read`：首选。输出带 `ref_xxx` 标注的页面结构，click/fill/select/choose/type 都引用这些 ref。
  默认只输出可交互元素（`--filter interactive`）；要看文字内容用 `--filter all`
- 读取表格时优先看输出顶部的 `table_summary`。它按表头组织行数据，比截图或普通 DOM 顺序更可靠。
  如果 `table_summary` 缺少关键列，不要猜测姓名、金额、日期等业务值；缩小范围重新 `read --ref` 或截图确认。
- 多任务/复杂控件页面优先看输出顶部的业务摘要，而不是从普通 DOM 顺序猜：
  - `overlay_summary`：当前可见菜单、候选列表、弹窗等浮层。优先使用其中的 item/option/action ref；浮层 ref 只对当前页面状态有效，点击、输入、滚动、浮层刷新后必须重新 `read`。
  - `filter_summary`：筛选字段 label/ref/value，确认条件是否填到正确字段。
  - `state_summary`：页面业务摘要文本，优先作为完成证据。
  - `choice_group_summary`：单选、分段、风险等级等选项组的 option ref 和 selected 状态。
  - `transfer_summary`：穿梭框面板、条目勾选状态、方向按钮 ref 和 direction。
  - `sortable_summary`：拖拽/排序项 label、rect、drop_before_point/drop_after_point 和可访问移动按钮。
  - `focused_editable`：当前拥有光标/焦点的可编辑区（label/role/rect）。输入前据此确认光标落在目标区；富文本正文即使是自研 `contenteditable`，也会以 `role="textbox"` 暴露为可输入目标。
  命令成功不等于任务完成；只有这些摘要或页面业务文本明确匹配目标，才标记子任务完成。
- 如果页面包含 iframe，iframe 内元素会显示成 `frame_<id>:ref_<n>`，后续 `click --ref`、
  `fill --ref`、`choose --ref`、`type --ref`、`scroll --ref` 可以直接使用这个完整 ref。
- 页面很长、iframe 很多或只想看某个局部区域时，用局部读取减少噪声：

```bash
blade browser read --iframe frame_18 --filter all --max-chars 30000
blade browser read --ref ref_12 --filter all
blade browser read --ref frame_18:ref_3 --filter all
```

- `--iframe frame_<id>` 只读取指定 iframe；`--ref` 只读取元素子树或 iframe 内元素子树。
- `screenshot`：需要确认视觉布局、图片内容、或 read 结果难以理解时使用。
  输出 PNG 文件路径，用 Read 工具查看
- 截图命令只表示图片已保存，不代表你已经看过图片。只有实际用 Read 工具查看图片后，才能说“从截图看到”。
- 从浏览器截图估坐标时，直接读你在 Read 图片上看到的像素坐标传给 `--x/--y`，并加 `--screenshot-coordinates`；CLI 会用最近一次 `screenshot` 的元数据换算成 viewport CSS pixel，不要自己心算，也不用 `--from-image-width/height`。
- 例如你在截图上估到目标点 `(370,820)`，直接执行：

```bash
blade browser click --x 370 --y 820 --screenshot-coordinates --expect-text "工作周报"
```

- 没有最近截图元数据、页面已明显变化，或无法给出 `--expect-text` 时，不允许坐标点击，先重新 `read` 或重新截图。
- 截图后直接写 `blade browser click --x 288 --y 308`（无 `--expect-text`）会被 CLI 拒绝，因为它没有目标文本供点击前校验。
- 坐标来自 `read` 输出的 viewport 坐标源（`rect`、`drop_before_point` 等）时直接使用裸 `--x/--y`；不要加 `--screenshot-coordinates`。例如：`blade browser click --x 408 --y 248 --expect-text "Are you a robot?"`。
- 如果当前模型或环境无法查看截图，必须降级使用 `read`、`read --ref`、状态摘要或页面业务文本验证；不能用不可查看的截图当完成证据。
- ref 在页面变化（导航、刷新、大幅 DOM 更新）后会失效，**操作前用最近一次
  read 的 ref**，过时就重新 read

## 选择控件怎么操作

- 原生下拉框、组合框、带明确选项的选择控件优先用 `select`，不要用连续 `ArrowDown` 猜位置。
- 常用方式：

```bash
blade browser select --ref ref_12 --option "每天"
blade browser select --ref ref_12 --value daily
blade browser select --ref ref_12 --index 0
blade browser wait 1
blade browser read
```

- `--option` 按页面可见文字选择；`--value` 按 option value 精确选择；`--index` 是最后兜底。
- `select` 失败并提示 `option_not_found` 时，先重新 `read` 查看当前可用选项，再改用更完整的选项文本、`--value` 或 `--index`。
- 目标不是选择控件并提示 `not_selectable` 时，重新 `read`，选择真正的 combobox/select/listbox ref。

## 输入框怎么填写

- 文本输入、textarea、富文本编辑器和聊天输入框优先用 `fill`，不要优先用 `type --clear`。
- `fill` 默认清空目标后填写完整文本；需要保留原内容时才加 `--append`。

```bash
blade browser fill --ref ref_8 --text "张三"
blade browser clear --ref ref_8
blade browser fill --ref frame_18:ref_3 --text "补充说明" --append
blade browser wait 1
blade browser read
```

- `fill` 成功会返回目标当前文本摘要；如果页面没有接收文本，重新 `read` 确认 ref 是否指向真正的输入控件。
- 需要清空字段或触发“必填”校验时，用 `clear --ref`，不要省略 `fill --text` 或凭空判断字段已清空。
- `fill` 失败并提示 `not_fillable` 或 `not_text_input` 时，重新读取页面，选择 input、textarea、contenteditable 或编辑器区域的 ref。
- `type` 保留为低层兜底：需要向当前已聚焦元素模拟连续输入、快捷键前输入，或 `fill` 无法覆盖的特殊控件时再用。

## 单选、复选和卡片选项怎么选择

- radio、checkbox、网页内可见选项、卡片式选项、`role="option"` 等优先用 `choose`，不要直接猜测坐标点击。
- Tree/TreeSelect 场景优先查看 `tree_summary`：它会给出节点 label、path、expanded、checked、checkbox_ref 和可能的 expand_ref。选择“华东销售组/数据组”等目标时，优先使用对应节点或 checkbox_ref；如果目标节点没有出现在当前 read 中，不要按顺序猜测或点相邻节点。
- Tree 目标未出现时，先找同一树里 collapsed 的父级或业务上可能包含目标的分组（例如“研发中心”下常见“平台组/数据组”），用 expand_ref 或父级 ref 展开，再 fresh read；目标仍不存在才说明该组件语义不足或数据未渲染。
- 已经从 `read` 看到具体选项 ref 时，直接选择该 ref：

```bash
blade browser choose --ref ref_20
blade browser wait 1
blade browser read
```

- 只知道选项文本时，在当前可见页面中按文本选择；如果想限制范围，可以同时提供容器 ref：

```bash
blade browser choose --option "现代设计风"
blade browser choose --ref ref_18 --option "上海"
```

- `choose` 失败并提示 `ambiguous_option` 时，使用更完整的选项文本，或先 `read` 后改用具体选项 ref。
- `choose` 失败并提示 `option_not_found` 时，先确认选项是否已经展开或在当前局部区域可见；必要时先点击/滚动/读取再选择。

## 穿梭框怎么操作

- Transfer/穿梭框优先查看 `transfer_summary`，不要从普通 DOM 猜。
- `panel 1`、`panel 2` 只表示当前摘要里的面板顺序；根据用户目标判断哪个是源面板、哪个是目标面板，不要假设永远从左到右。
- 操作流程固定为：在源面板中选择目标条目 -> 点击指向目标面板的方向按钮 -> fresh `read` 验证目标面板包含这些条目。
- `checked="true"` 只表示该条目在当前面板里被选中，通常只是“待移动”状态；它不等于已经移动完成。
- `buttons` 里的 `direction="to_next_panel"` / `direction="to_previous_panel"` 表示移动方向。目标面板在当前面板之后时用 `to_next_panel`，目标面板在当前面板之前时用 `to_previous_panel`。
- 如果方向按钮 disabled，说明当前没有可移动的已选条目、选错了面板，或目标条目已经在目标面板；先 fresh `read` 确认面板和 checked 状态，不要连续点击条目并宣布完成。

## 级联、滑块和上传怎么操作

- Cascader/级联选择器优先依据 `overlay_summary`、`cascader_summary`、`visible_option_summary` 和可见路径逐级选择，不要用坐标或选项顺序猜。`visible_option_summary` 是兼容提示；如果同时存在 `overlay_summary`，优先使用 `overlay_summary` 中的 option ref。
- 选择“华南 / 深圳 / 南山”这类路径时，每点一级都 `read` 一次，确认下一列出现目标选项。若组件库没有稳定暴露可见选项，说明该子任务不可稳定完成并继续后续任务。
- Slider 出现频率较低，不使用专用命令。硬规则：优先 `click --ref <slider-ref>` 聚焦滑块，再用键盘调整，不要优先拖动。
- 推荐流程：`read` 获取 `slider_summary` 当前值和 ref -> `click --ref <slider-ref>` 聚焦 -> 先用 `key PageUp/PageDown` 做大步调整，接近目标后再用 `key ArrowRight/ArrowLeft` 微调 -> 每次或每组按键后 `read` 验证 `slider_summary` 或业务标签里的数值。
- 不要用大量连续 `ArrowRight/ArrowLeft` 做长距离调整；这些方向键通常只移动 1 个 step。需要从 60 到 80 这类跨度时，优先 PageUp/PageDown 或 Home/End 后微调。
- Slider 禁止一开始使用 `click --x --y` 或拖拽坐标。只有 ref 聚焦 + 键盘调整失败、read 无法提供 slider ref、且已说明风险时，坐标才是最后降级。
- Slider 未达到目标值时，不要说“接近完成”。例如目标 80%，读到 78% 就仍未完成；可再用键盘微调或说明无法精确达到。
- 文件上传不要尝试操作系统原生文件选择框，也不要用 `fill` 填文件路径。找到 `upload_summary` 中 `type=file_input` 的 ref 后使用：

```bash
blade browser upload --ref ref_42 --path "/path/to/file.pdf"
blade browser wait 1
blade browser read
```

- 如果 `click` 上传按钮后打开原生文件框、页面卡住或返回能力边界，说明 user-browser 不能操作 OS 文件框；改用 `upload`，或让用户人工选择文件。
- 用户要求上传本地文件时，必须保留用户提供的宿主机路径原文，先 `read --filter all` 找 `upload_summary type=file_input`，然后直接 `upload --ref ... --path "<用户提供的路径>"`；不要先点击上传按钮，不要把宿主机路径改写成 agent 工作区路径。
- 如果只有 `upload_summary type=upload_trigger` 或可见按钮“选择附件/上传附件”，不要点击它；这通常会打开 OS 文件框。应说明当前页面未暴露可自动设置的 file input，或要求更新/重载扩展后重新 read。

## 目标页面隔离

- 用户要求“控制我的浏览器打开某个地址”时，优先用 `blade browser open <url>` 新开被控页并绑定本会话。
- 同一任务里一旦 `open <url>` 成功，后续不要再次 `open` 同一个 URL。需要恢复状态时只用 `status`、`read` 或 `screenshot`。
- 只有以下情况才再次 `open`：`status` 显示没有绑定页、命令明确返回 `no_bound_tab`/`tab_closed`/`stopped_by_user`、用户明确要求重置页面、或当前绑定页明显不是目标页。
- 不要默认复用 `status` 中已有的绑定页：如果它明显是用户正在使用的无关页面，或你无法确认它就是本次任务的目标页，
  重新 `open <url>`，不要把无关页 `navigate` 到目标地址。
- 如果当前绑定页可能就是用户正在聊天、阅读或工作的页面，不要对它执行跳转；新开页面可以避免破坏用户上下文。
- 只有确认当前绑定页是本次任务的目标页后，才在该页继续点击、输入、滚动。
- 如果用户明确要求必须在某个已打开页面上操作，可以使用用户手动指派的页面；操作前仍要 `read` 或截图确认 URL、标题和页面内容。

## 复杂页面策略

- 优先点击带明确业务文字的按钮、菜单和标签页。
- 打开菜单、下拉框、候选列表、弹窗后，先看 `overlay_summary`；只要目标项有 ref，就用 `click --ref` / `choose --ref` / `select --ref` 等语义操作，不要转去截图坐标。
- 业务弹窗出现后，后续操作优先在弹窗内完成；关闭或确认弹窗后再重新读取页面。
- 关闭 Modal/Drawer/Popover 时，优先级固定为：点击 read 中明确的“关闭/取消/X”按钮 ref；其次按 `key Escape`；最后才考虑坐标。不要一开始用 `click --x --y` 关闭抽屉。
- 日期选择器、下拉框、tooltip、popover 属于控件浮层，不要自动当作业务弹窗关闭；根据控件语义继续操作。
- 关闭弹窗后，用新的全量 `read` 验证当前页面状态，不要继续 `read --ref` 关闭前的弹窗 ref；旧 ref 可能指向隐藏或过渡残留节点。
- 如果 `click` 返回元素不可见或不可点击，说明 ref 很可能已过期；重新全量 `read`，不要继续用同一个 ref 或坐标反复点击。
- 同一按钮不要连续盲点。点击后先等待并读取页面，确认是否进入加载、成功、失败或禁用状态。
- ref 失效或报 `Element ref_x not found` 时，重新 `read`，不要继续复用旧 ref。
- 页面内容被截断时，先操作已显示的关键控件；仍缺信息再增大 `--max-chars`、滚动或截图。
  如果知道目标区域，优先用 `read --ref <ref>` 或 `read --iframe frame_<id>` 缩小范围。
- 如果当前视口或当前 `read` 没有出现目标控件/目标文本，不要直接判定不存在；先执行有限滚动查找：向下滚动并 fresh `read`，必要时再向上回查。通常最多 2 到 3 次滚动；仍找不到时再说明页面当前未暴露该目标或需要更具体定位。
- 滚动查找过程中，每次滚动后都以新的 `read` 为准，不要继续使用滚动前的旧 ref。
- 页面里有多个输入框时，优先依据可访问名称、placeholder、附近标题、`context`、`region` 和可见问题选择目标；
  不要只按 DOM 顺序或坐标猜。控件有明确 `aria-label` 或业务标签时，优先使用这些语义。
- 页面里有多个下拉框时，优先依据可访问名称、当前值、候选 option、附近标题和 `context` 选择目标，再用 `select` 设置值。
- 输入、保存、切换标签页、打开弹窗、提交表单等动作后，先 `wait 1` 再 `read`，确认页面状态。
- `read` 不应把“停止智能体控制”等 Blade 控制层按钮当成业务页面按钮。如果 click 提示目标属于控制层，重新读取并选择网页业务元素，不要继续点击控制横幅。

## 日期和时间控件怎么操作

- 日期、时间、月份和日期范围控件优先使用 `fill`，不要优先逐年逐月点击面板。
- 常见格式：
  - 日期：`YYYY-MM-DD`
  - 日期范围：分别填写开始和结束输入框
  - 月份：`YYYY-MM`
  - 时间：优先照页面 placeholder 或已有值格式填写

```bash
blade browser fill --ref ref_8 --text "2024-01-01"
blade browser fill --ref ref_9 --text "2024-12-31"
blade browser wait 1
blade browser read
```

- 如果值显示但筛选未生效，先尝试触发提交事件：

```bash
blade browser key Enter
blade browser key Tab
blade browser wait 1
blade browser read
```

- 如果输入框是 readonly、fill 后值被还原、或页面没有真实 input，再打开日期面板，用 `read` 找年份/月/日按钮或日期格子的 ref 逐步选择。
- shadcn/Radix 风格可能是 Button + Popover + Calendar，没有真实输入框；这种场景直接走面板选择。
- 面板 fallback 失败后不要无限重试，保存截图和 read 输出，说明日期控件无法稳定控制。

## 和网页内 Agent 或多轮表单对话时

- 把自己当成当前网页的用户，而不是按预设脚本批量填字段。每一轮都先读取页面的**当前最新问题**，
  只回答这个问题或完成当前一步。
- `read` 的状态摘要如果出现“最近问题”“可见选项”或“页面可输入或可选择”，说明页面已经在等你作为
  用户回应；此时不要继续等待“生成完成”，应根据当前问题点击选项或输入回答。
- 如果 `read` 的状态摘要出现“页面有生成/处理中信号”，先等待并重新读取；只有输入框或选项真实可用、
  且没有实时生成信号时，才输入或点击。
- 连续等待最多两轮。两次 `wait` 后如果最新问题、可见选项或输入框仍在，必须开始回答；只有页面没有可用输入、
  没有可选按钮、且最新内容确实还在变化时，才继续等待。
- 如果页面最新问题是确认、追问、是否继续、是否还有其它条目、是否跳过等，不要提前进入下一步；
  先按这个问题回答，例如“没有了，继续下一步”或“有，下面是第二条...”。
- 即使你原本计划下一步输入某类信息，也必须以页面当前问题为准；如果截图/read 看到的问题和计划不一致，
  以页面为准，暂停计划。
- 对截图不要自由发挥。行动前先从 `read --filter all --max-chars 12000` 或截图中抽取当前问题和可见选项；
  如果你不能明确说出页面正在问什么，就先重新 `read` 或截图，不要根据预设流程猜测。
- 没有实际执行 `screenshot` 并查看图片时，不要说“从截图看”。`screenshot` 命令只保存图片，不代表已经看过图片；必须用 Read 工具查看图片后，才能基于截图判断弹窗、表格或视觉状态。
- 选择选项时，必须选择页面当前可见问题下的选项。例如页面问“视觉风格”时，只能选择风格相关选项或在
  “其他”中填写风格；不要把它误判成“信息收集方式”等其它步骤。可见选项优先用 `choose`。
- 页面仍在“思考/生成/等待工具”时不要输入，先 `wait` 后重新 `read`。

## 输入框失败恢复

- `fill` 或 `type` 之后不要立刻按 Enter；先 `wait 1` 再 `read` 或 `screenshot`，确认文本真的出现在输入框里。
- 如果 `fill --ref` 返回成功但页面没有文字，重新 `read` 选择更靠近真实输入区域的 ref。
- 如果 `type --ref` 返回成功但页面没有文字，通常是 ref 指向输入框外层容器或复杂编辑器。先
  `click --ref <同一个输入框 ref>` 聚焦，再执行不带 ref 的输入：

```bash
blade browser click --ref ref_37
blade browser type --text '要输入的完整内容' --clear
blade browser wait 1
blade browser read
blade browser key Enter
```

- 复杂长文本尽量用单引号包住 `--text '...'`，如果文本内部含单引号再做转义；避免外层双引号和正文中的双引号互相截断。

## 错误处理

| 错误 | 含义 | 怎么办 |
|------|------|--------|
| 插件未连接 | 用户没装插件或没连接 | 告知用户：在设置页「设备与连接」区域下载插件，解压后加载到浏览器，填入本站地址和 API key |
| 没有绑定页面 | 本会话还没绑定页面 | 用 `open <url>` 打开，或请用户在插件中把页面交给本会话 |
| 页面已关闭 | 用户关掉了绑定的标签页 | 用 `open` 重新打开，或询问用户 |
| 用户已停止 | 用户点了停止按钮收回控制 | 停止操作，询问用户意图，不要重试 |
| 超时 | 页面卡住或加载太慢 | 先 `screenshot` 或 `read` 看页面状态再决定；截图不可查看时用 read 兜底 |
| Element ref_x not found | ref 已失效 | 重新 `read` 获取最新 ref |
| Frame frame_x not found | iframe 引用已失效 | 重新全量 `read` 获取最新 frame ref |
| not_file_input | 目标不是文件输入控件 | 重新 `read` 找 `upload_summary` 中的 file_input ref |
| blade_control_overlay | 命中 Blade 控制层 | 重新选择网页业务元素，不要点击控制横幅 |

## 注意事项

- 涉及**支付、删除、发布**等不可逆操作前，先向用户确认
- 不要用浏览器控制去抓取大量页面数据（应该用 WebFetch/爬虫类方案）；
  它的价值是"在用户登录态下操作具体页面"
- `read` 输出过长时用 `--max-chars` 截断，或先 `--filter interactive` 缩小范围
