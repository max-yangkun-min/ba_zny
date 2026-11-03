# 最小持久列表

先读取 `mod_capabilities` 的 component/action schema 及 `data-and-demo.md`。以下是 view 和一个写动作的起点，实例绑定 `mod_data_create` 返回的 dataSource；业务资料存在 records，输入草稿存在 state。

view：

```js
({state, data, event}) => {
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const next = {...state};
  if (event.type === 'input' && event.action === 'title') next.title = event.value;
  let action;
  if (event.type === 'click' && event.action === 'add' && next.title?.trim()) {
    action = {name:'add', args:{title:next.title.trim()}};
  }
  if (event.type === 'result' && event.name === 'add') next.title = '';
  const items = Object.entries(data.records.items || {});
  return {html:`<label>事项<input data-action="title" value="${esc(next.title)}"></label><button data-action="add">添加</button><ul>${items.map(([,item])=>`<li>${esc(item.title)}</li>`).join('')}</ul>`, state:next, ...(action ? {action} : {})};
}
```

add 动作的 code（声明 write:true）：

```js
({args, data}) => {
  const title = String(args.title || '').trim();
  if (!title) throw new Error('请填写事项');
  const index = Math.max(0, ...Object.keys(data.records.items || {}).map(key => Number(key.replace('item-', '')) || 0)) + 1;
  return {changes:[{op:'put',collection:'items',key:`item-${index}`,value:{title}}],result:{title}};
}
```

动作写入由平台在同一数据修订内处理；不要在 mount 或 result 事件再次发起写动作。

保存后用真实草稿预览：输入事项→添加→检查列表→刷新→再次检查。`mod_invoke` 使用相同业务契约，可帮助定位动作问题；界面事件与状态恢复仍需在浏览器操作。修改现有界面保留实例、组件 id 与 dataSource，只追加组件版本并更新目标引用。

开发预览的交互在独立 Playwright 浏览器中完成，定位 `iframe[title="定制面板"]` 内的实际控件；等待相应业务结果出现后再继续操作或断言。每个任务只操作自己创建的 page。直接扫描共享 Chrome 的 CDP 标签会混入其他并行工作的预览，导致操作错误页面和反复验证。用户办理外部网站业务时仍遵守 sandbox-browser 技能。
