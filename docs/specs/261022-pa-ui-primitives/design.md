# PA 基础交互组件收敛

关联：#3871。基线：a1402aaaa（PA 最近一次浮层改动）。

## 问题与选择

最近文件的 Tooltip 已使用共享 shadcn/Radix 组件，但 PA 用直属 SVG 选择器隐藏箭头。Radix 给箭头增加定位 span，SVG 又带内联 display，导致黑色尖角仍显示。共享 TooltipContent 增加默认开启的 showArrow，PA 显式关闭；删除猜测库内部结构的 CSS。其他消费者默认行为不变。

PA 通用 Modal 与连接器表单原先分别管理原生 dialog，并手写遮罩命中、Esc 和焦点恢复。统一使用仓库共享 shadcn Dialog，由 Radix 处理焦点圈定、模态隔离、Esc、外部点击和嵌套层级。PA 的 Modal 仅提供业务标题、现有样式及请求处理中禁止关闭；这些弹窗由业务状态而非 DialogTrigger 打开，因此保留打开前焦点的引用，关闭后恢复。

删除 useDialogBackdrop、showModal/close 生命周期和手写退场动画状态。关闭由业务状态卸载弹窗，入场动画与减少动态效果设置保留。连接器仍等待浏览器控制释放与授权取消完成后才由父级移除，失败仍留在原表单显示错误；不改变授权 API、保存和重置动作。

Portal 将连接器弹窗移出设置 DOM，因此将其样式作用域调整到弹窗自己的 class，并在弹窗提供原先从设置继承的颜色变量；不提高嵌套弹窗的固定 z-index。

## 全部组件检查结果

| 组件范围 | 基础能力与处理 |
| --- | --- |
| ChatMenu | 已使用共享 Radix DropdownMenu，保留 |
| RecentArtifact / ArtifactIcon | 使用共享 Radix Tooltip，显式关闭箭头 |
| 设置、定时任务、任务/工作详情、文件预览、重置确认 | 全部消费统一 Radix Modal |
| ConnectorConnection | 两类连接表单统一到同一个 Modal，覆盖设置内嵌套弹窗 |
| SettingsPanel、ModelSettings、EmailSettings、Connectors | 原生 button/input/select/checkbox 等保留浏览器输入、表单校验；页面切换与筛选属于业务状态，不再实现额外浮层 |
| Schedules | 展开业务详情与内联确认保留；原生 details/summary 不重复造组件 |
| App 聊天、Artifacts | 业务消息/文件卡片和布局保留；Markdown 已使用 react-markdown/remark-gfm，图标使用 lucide |
| Browser | 远程画面、输入法、控制权是产品专属能力，保留；外层连接授权弹窗使用 Radix |
| Avatar | 视频与图片展示属于业务视觉，保留 |

不新增组件库，不修改消息、SDK 协议、API 或持久化，不发布或部署。根 AGENTS.md（指向 CLAUDE.md）补充成熟组件优先的长期约定。

## 验证

- PA 生产构建（包含 TypeScript 检查）通过。
- 临时浏览器夹具直接消费真实 RecentArtifact、Modal、共享 Tooltip 与 PA CSS：文件提示无 SVG，默认 Tooltip 仍有箭头；设置尺寸正常，连接器嵌套关闭只影响顶层；Esc/遮罩关闭、焦点恢复、忙碌时禁止关闭、390px 手机布局及减少动态效果均通过。
- 新增 Modal 的 Biome lint 通过；其余 PA 旧文件仍有既有 lint 问题（已用 HEAD 原文件复核），未扩展本次修复范围。共享 UI 类型检查通过。
- Review 发现共享 Dialog 的 w-full 工具类会覆盖 PA components 层宽度；改用低优先级的非分层基础宽度，保留各业务变体覆盖。浏览器复核普通、wide、任务、工作、连接器、浏览器和设置共七种弹窗，在 1280px 与 390px 下均保留宽度上限和边距。
- 检查本次共享 Tooltip 的默认行为，未修改其他宿主的调用参数。
- 夹具使用模拟内容；未操作真实授权或执行重置，未验证服务端业务逻辑。
