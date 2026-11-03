# 完整界面布局

`config.layout` 可以是布局树（原 `columns` / `rows` / `tabs` 只作为简单预设）。每个节点有稳定的 `id`，内容实例保持原 UUID。更新排列不重建组件、主会话或业务数据。

```json
{"id":"root","type":"row","gap":12,"padding":12,"children":[
  {"id":"assistant","type":"block","title":"助手","size":{"weight":1},"min":280,"content":{"host":"chat"}},
  {"id":"work","type":"column","size":{"weight":2},"children":[
    {"id":"map","type":"block","title":"地图","content":{"instance":"原地图实例 UUID"}},
    {"id":"details","type":"block","title":"详情","content":{"instance":"原详情实例 UUID"}}
  ]}
]}
```

- `block` 只引用一项 `content`：`{instance: UUID}`，或 `{host: "chat"|"messages"|"input"|"activity"|"files"|"goals"|"navigation"|"status"}`。`chat` 组合真实消息和输入，也可分别放置。平台内容不能重复挂载。允许全部隐藏对话；平台“切换 Mod”菜单始终可达，选择“默认助手”即可关闭所有 Mod。
- `row` 横排，`column` 竖排，`stack` 页签；`children` 可递归组合。`stack.active` 为子节点 id。
- 尺寸：`size:{px:240}` 或 `{weight:2}`；`min/max` 为像素，`gap` 为像素，`padding` 为像素或 `[上下,左右]`。结构、尺寸与显示项由你按用户的自然语言要求修改；界面不提供布局编辑模式。`hidden` 隐藏且可找回。
- 标题：`title`；`header:{visible:true,position:"top"|"bottom",reveal:"always"|"hover",height:36}`。
- 外观：`look:{theme:"light"|"dark"|"graphite"|"paper"|"ink"|"moss"|{light,dark},fonts:[{family,source:"本地字体路径"}],colors:{canvas,panel,foreground,muted,header,input,user,assistant,border,accent},background,color,accent,font,fontSize,border,borderWidth,focus:{border,background},radius,shadow:"sm"|"md"|"lg",image}`。支持纯色或 CSS 渐变；图片必须是同源本地路径，不依赖公网 CDN。字体使用客户端已安装或产品内置字体。
- 任意节点的 `floating`：`[{id,node,edge:"left"|"right"|"top"|"bottom",align:"start"|"center"|"end",peek:44,hidden:false}]`。`node` 是完整布局子树；边缘抽屉可展开，也可拖动吸附。
- 任意节点的 `windows`：`[{id,node,kind:"window"|"dialog"|"popup",title,x,y,width,height,open:true,keep:true,frame:true}]`。窗口内继续组合树；不要在树的别处重复挂载同一实例。

先从用户任务确定主次和阅读尺度，再组织布局；不要把所有管理按钮或资料表同时铺开。需要左右嵌套时使用布局树，不把整套界面塞进一个巨大组件。用户可以只保留业务界面与输入，或定制成多窗口桌面。

当前约束：单份配置最多 64 KB，树最多 160 个节点/16 层，组件实例最多 24 个；超出时明确报错，不默默截断。草稿预览里的平台内容为占位，不暴露账号消息；真实 PA 中预览和启用后接入原主会话。

根节点 `chrome:false` 可隐藏默认 Mod 工具条，平台恢复按钮仍显示。自定义工具条/导航组件可在用户点击时返回 `layout:{type:"show"|"hide"|"toggle"|"select",id:"已声明节点/浮动/窗口的 id",child:"stack 的子节点 id"}`。它只操作本 Mod 已声明的布局目标，不执行命令或授予业务权限。首次挂载/数据刷新不发起布局动作。

`windowDrag:true` 标记面板标题为原生客户端的窗口拖动区域（浏览器内不改变浏览器装饰）。窗口 `keep:true` 才保留运行中打开状态；未保留的窗口在刷新/再次进入时关闭。根布局和原组件实例不因关闭所有 Mod 而删除。

平台内容还包括 `preview`（打开文件的预览）、`browser`（助手打开的浏览器）和 `schedules`（定时任务）。布局中有 `preview` 时，从文件列表或消息打开文件会直接显示到该节点，不额外挤出固定侧栏；没有该节点时沿用 PA 原有预览入口。文件/目标等面板首次使用只加载自身，不能让其他面板或输入区一起变成加载页。

平台在画布之外保留顶部操作空间；业务视图、浮动窗口与弹窗由宿主避让，不要在组件中硬编码右上角留白。

用户用聊天要求新建、调整结构/尺寸/外观、增加功能或修复界面。完成预览和实际交互验证后交付可用版本；布局编辑、面板移动和版本管理不交给用户手工完成。页签、放大和抽屉开关用于查看现有内容。
