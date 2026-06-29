# BA UI Polish 原型开发说明

本文汇总本轮原型调整中明确过的产品与开发约束。后续研发实现时，以这些原则理解 `index.html`、`chat.html`、`software_factory_workspace.html` 三个页面的关系。

## 页面职责

- `index.html` 是入口页/首页，只负责启动任务和路由分流。
- `chat.html` 是普通对话页，也是后续软件工厂工作区的基础页面骨架。
- `software_factory_workspace.html` 是软件工厂工作区，必须基于 `chat.html` 小改，不要另起一套完全独立的页面。

## 路由关系

- 首页历史记录、演示入口、首页输入框提交，进入 `chat.html`。
- 首页左侧“软件工厂”和快捷入口“应用开发”，进入 `software_factory_workspace.html`。
- `chat.html` 左下角“软件工厂”入口，进入 `software_factory_workspace.html`。
- 工作区左上角 logo 点击返回 `index.html`。

## 统一壳层

- 入口页、普通对话页、软件工厂页的左侧栏要保持一致。
- 首页 logo 可以更大、更显眼；进入 `chat.html` 和 `software_factory_workspace.html` 后 logo 变小，不再抢视觉焦点。
- 对话页和软件工厂页的左侧栏必须通高，不能被顶部 header 压住。
- 不要恢复左下角的“演示”底部按钮/条。
- 左侧“软件工厂 / 定时任务”放在左栏底部。

## Header

- 普通对话页顶部右侧只保留：
  - theme icon button
  - 左侧隐藏 icon button
  - 右侧隐藏 icon button
  - 用户名 pill 和下拉菜单
- 用户名 pill 保留，并放在 header 最右侧。
- 软件工厂工作区仍然使用 `chat.html` 的单行 header。
- 软件工厂顶部 tabs 需要保留，并放在 header 中合适的位置：
  - 对话
  - 任务进度
  - 代码变更
  - 项目文件
  - 预览与发布
- Header 不要做成两行；单行时要避免标题、tabs、用户菜单互相重叠。
- 宽度不足时，优先让标题省略、tabs 收缩或只显示 icon。

## 对话与输入框

- `chat.html` 和 `software_factory_workspace.html` 的中间区域都是 chat message stream。
- 软件工厂的项目报告也应作为 agent 消息内容展示，不要改成独立文档页。
- 底部输入框要和首页输入框保持一致：
  - 大圆角文本域
  - 左侧加号
  - 右侧问号、麦克风、发送按钮
- 问号 hover 后显示：
  - Enter 发送
  - Shift+Enter 换行
  - / 调用技能
  - @ 引用文件

## 普通对话页右侧面板

- 右侧只保留“文件树 / 预览”。
- 不要恢复“终端”tab。
- 项目文件树使用类似飞书文档的 hover 浮出效果。
- 右侧增加 pin/icon button：
  - 未激活时，项目文件 tree 是浮出形态。
  - 激活时，项目文件 tree 常驻显示。

## 软件工厂工作区

- 软件工厂工作区不是单独复刻截图，而是基于 `chat.html` 进行融合修改。
- 需要大体包含软件工厂现状截图里的要素：
  - 项目对话/初始化上下文
  - 软件工厂顶部功能 tabs
  - 中间项目初始化/验证结果/看板状态/访问地址等内容
  - 右侧任务进度列表
  - 文件和预览 tab 仍作为右侧 panel 的能力入口保留
- 右侧 panel 默认展示“任务进度”。
- 文件、预览仍保留为 tab，因为底层仍继承 chat 的右侧 panel 合同。

## 命名

- 原本误命名为软件工厂工作区的普通对话页，应命名为 `chat.html`。
- 真正的软件工厂工作区命名为 `software_factory_workspace.html`。
- 避免继续使用旧的 `software-factory-workspace.html`。

## 原型说明写入方式

- 所有页面都要写入研发说明，不只写软件工厂页。
- 每个页面都应包含：
  - `<meta name="prototype-note">`
  - 源码中的 `Prototype implementation notes for engineering` 注释
  - 关键区域的 `title="研发说明：..."`
  - 页面右下角可展开的“研发说明”

## 视觉取向

- 不要为了软件工厂单独做一套和 `chat.html` 差异很大的深色壳层。
- 软件工厂页应该看起来像 chat 页面自然扩展出的工作区。
- 页面之间切换不要突兀；左侧栏、输入框、header 交互要保持一致。
