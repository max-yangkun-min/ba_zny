---
name: mod-development
description: 用户要求定制 PA 界面、创建或修改 Mod、增加组件、调整布局或恢复坏版本时使用。
---

# 定制工作界面

Mod 组合组件实例和布局，PA 仍只有一个主会话。只改用户指定的 Mod；没有指定扩大范围时不改其他实例。对话与输入可参与布局，仍使用唯一主会话。平台保留右上角“切换 Mod”，选择“默认助手”关闭所有 Mod；不删除业务或停止任务。授权由平台处理。

用户用对话提出要新建或修改什么，不让用户手工选择组件、填写布局参数。组织内创建后要让同事使用时，先用 `mod_organizations` 确认组织；根据用户已说明的团队选择，多个组织且语境不明时只问团队名称。复用下述开发能力，实际预览并启用后用 `mod_publish` 发布固定版本；安装组织已有界面用 `mod_install`，不重复生成代码。发布默认不共享业务数据，安装得到独立空数据源；用户明确要求共用业务资料时才声明相应数据源及所需读写权限。权限不足如实说明，不绕过组织管理员或改写授权。不要让用户去手工管理页完成本可通过这些工具完成的步骤。

先用 `mod_list` 查当前配置和草稿。内置 `notes`、`map`、`game` 的版本是 1，可复用，也可用 `mod_component_save` 开发任意新的 HTML/SVG 交互组件。每个实例使用稳定 UUID，换布局不换实例；修改既有组件先用 mod_component_read 读取当前固定版本，再沿用其 id 保存新 version，只更新目标实例的固定引用；不传 id 表示另建组件。

组件 view 是一个自包含纯 JavaScript 函数表达式：

```js
({state,config,data,event}) => {
  const count = (state.count || 0) + (event.type === 'click' && event.action === 'add' ? 1 : 0);
  return {html: `<button id="add" data-action="add">计数 ${count}</button>`, state: {count}};
}
```

在受限解释器中执行，没有 DOM、Node、网络、文件、凭据、模块加载器或自由后台进程。可以自行编写复杂业务/交互逻辑及 HTML/SVG/CSS；动态文本先转义再放入 HTML。HTML 是显示内容，不执行脚本；链接、嵌套页面和提交表单不作为能力通道。交互目标用 `data-action`；收到 click/input/change 事件及 action/id/value/checked；需要键盘/指针事件的元素分别声明 `data-keyboard="true"` / `data-pointer="true"`。组件把草稿、选择、缩放等恢复所需信息放进返回的 state。宿主在用户提交问题时自动将可见实例的 state 冻结并注入同一主会话；个人选择/缩放留在 state，业务结果才写入 records。业务记录通过 data 查询，不把全库重复塞进 state；核对升级效果要检查新固定版本的预览或正式界面；原输入中的冻结快照不会随升级刷新，不能拿旧状态否定新界面。每个面板的 state 上限为 24000 字符。较长快照只内联摘要，按 stateRequestId 用 mod_view_read 读取提交时的完整状态和配置，不改读用户当前选择。不要仅放在闭包里。同一组件升级沿用 stateFormat；更换组件或不兼容的状态格式使用新实例标识，保留原面板和旧内容。

需要平台业务动作时返回 `action: {name,args}`。动作结果以 `{type:'result',name,result}` 事件返回；仅在相应用户交互下发起写操作，首次挂载只允许读取，资料更新/结果事件只更新显示，不重复发起动作。定义 actions 时提供纯函数 code、write 声明和说明。数据和可写操作由平台绑定，不由生成代码自报用户身份或扩大权限。

用 `mod_create` 创建空组合，或保留现有 Mod 的其他实例后用 `mod_draft` 保存完整草稿。`mod_preview` 返回限当前草稿、30 分钟有效的 PA 预览地址，沙盒浏览器可直接打开，无需登录或取得完整账户凭据；打开检查实际界面、交互和状态恢复，失败继续保存新版本/草稿。预览使用独立测试数据，不发送正式通知或写正式业务。成功后 `mod_enable` 启用；冲突先重新读取，不静默覆盖。向用户说明如何打开/切换，不声称仅保存代码就已完成。

`mod_restore` 只恢复该 Mod 的配置和代码，不撤销已发生的业务动作或删除数据。不兼容的状态/数据格式不能通过清空旧内容来伪装恢复。坏组件可恢复默认界面后继续修复。

涉及持久数据、后端动作或附件演示业务时，先读 [数据与演示系统契约](references/data-and-demo.md)。

布局可改整个界面，不是仅聊天上方的面板。需要嵌套布局、浮动抽屉、窗口或改变 PA 外观时，读取 [完整界面布局](references/layout.md)。

归档保留历史；用户要求找回时，用 mod_list includeArchived 定位原 Mod，再用 mod_archive archived=false 恢复，不重新创建副本。
