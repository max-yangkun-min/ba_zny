---
blade_builtin: true
name: browser-control
description: >
  控制用户浏览器页面的操作手册：通过 `blade browser` 命令操作用户浏览器中
  绑定到当前会话的网页（打开、读取、点击、输入、滚动、截图）。
  当用户要求"帮我操作我的浏览器/这个网页"、"在某网站上帮我查/填/点"、
  "打开某网页操作一下"、"看看我浏览器里这个页面"，或任务需要在用户登录态的
  网站上执行操作（用户已有 cookie/登录态的内部系统、网页表单）时，先读本 skill，
  然后在 bash 里调用 `blade browser ...`。前提：用户安装并连接了 Blade 浏览器插件。
---

# 浏览器控制（blade browser）

通过用户安装的 Blade 浏览器插件，控制用户浏览器中**绑定到当前会话**的页面。
操作发生在用户自己的浏览器里，带用户登录态——适合操作用户已登录的网站。

## 前提与绑定模型

- 用户需安装 Blade 浏览器插件并用 API key 连接（插件在 Blade 设置页「高级」区域下载）
- 当前会话同一时刻只控制**一个**页面，两种绑定方式：
  1. 你执行 `blade browser open <url>` 打开新页面，自动绑定本会话
  2. 用户在插件 popup 中手动把某个页面"交给"本会话
- 用户随时可以点击页面上的「停止智能体控制」按钮收回控制权，此时命令会失败
  （提示"用户已停止"），**应尊重用户决定，不要反复重试**

## 命令一览

```
blade browser status                   # 插件是否在线、当前绑定的页面
blade browser open <url>               # 开新页面并绑定到本会话
blade browser navigate <url>           # 已绑定页面跳转
blade browser read [--filter all] [--max-chars N]   # 读页面结构（带 ref 标注）
blade browser screenshot [-o path]     # 截图存为 PNG 文件，输出路径
blade browser click --ref ref_12       # 点击元素（或 --x/--y 坐标）
blade browser type --ref ref_12 --text "..." [--clear]   # 输入文字
blade browser key <按键>               # Enter / Tab / Escape / ArrowDown 等
blade browser scroll [--ref ref_12 | --dy 300]      # 滚动到元素或按像素滚动
blade browser wait <秒数>              # 等待页面加载（≤30 秒）
```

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
blade browser type --ref ref_8 --text "搜索关键词" --clear
blade browser key Enter

# 5. 等待 + 再感知，确认操作生效
blade browser wait 2
blade browser read
```

## 感知方式怎么选

- `read`：首选。输出带 `ref_xxx` 标注的页面结构，click/type 都引用这些 ref。
  默认只输出可交互元素（`--filter interactive`）；要看文字内容用 `--filter all`
- `screenshot`：需要确认视觉布局、图片内容、或 read 结果难以理解时使用。
  输出 PNG 文件路径，用 Read 工具查看
- ref 在页面变化（导航、刷新、大幅 DOM 更新）后会失效，**操作前用最近一次
  read 的 ref**，过时就重新 read

## 错误处理

| 错误 | 含义 | 怎么办 |
|------|------|--------|
| 插件未连接 | 用户没装插件或没连接 | 告知用户：在设置页「高级」区域下载插件，解压后加载到浏览器，填入本站地址和 API key |
| 没有绑定页面 | 本会话还没绑定页面 | 用 `open <url>` 打开，或请用户在插件中把页面交给本会话 |
| 页面已关闭 | 用户关掉了绑定的标签页 | 用 `open` 重新打开，或询问用户 |
| 用户已停止 | 用户点了停止按钮收回控制 | 停止操作，询问用户意图，不要重试 |
| 超时 | 页面卡住或加载太慢 | 先 `screenshot` 看页面状态再决定 |
| Element ref_x not found | ref 已失效 | 重新 `read` 获取最新 ref |

## 注意事项

- 涉及**支付、删除、发布**等不可逆操作前，先向用户确认
- 不要用浏览器控制去抓取大量页面数据（应该用 WebFetch/爬虫类方案）；
  它的价值是"在用户登录态下操作具体页面"
- `read` 输出过长时用 `--max-chars` 截断，或先 `--filter interactive` 缩小范围
