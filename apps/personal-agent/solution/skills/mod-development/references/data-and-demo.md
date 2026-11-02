# 数据与演示业务

`mod_data_create` 创建业务数据源，实例 `dataSource` 固定引用其 ID。UI 的 `data` 与 `mod_data_read` 返回相同的 `{id,revision,records}`；records 按集合名、业务 key 索引。每份面板快照最多 200 条记录和 512000 字符，超限明确拒绝，不截断成完整事实。组件 `dataFormat` 必须匹配数据源格式。预览自动使用独立 namespace，不读取/修改正式记录。

`mod_invoke` 和界面 action 使用相同绑定：`{modId,revision,instanceId,draftId?}`。使用本条输入的固定来源，不在投递/重试时换成最新界面。requestId 在重试同一动作时保持不变。数据已变化会拒绝写入，重新查询后重新判断。

后端动作函数收到 `{args,data,config}`，返回 `{result, changes?}`。changes 每项为 `{op:'put',collection,key,value}` 或 `{op:'delete',collection,key}`，只作用于绑定的数据源；不可指定任意用户或其他数据源。write:false 的动作不能写数据。

```js
({args,data}) => ({
  result: {created: args.id},
  changes: [{op:'put', collection:'todos', key:args.id, value:{text:args.text,done:false}}]
})
```

## 演示外部系统

用于附件业务效果验证，没有真实客户业务；资料是模拟的，查询、审批、写入和审计记录真实保存。组件声明 `services:['demo-business']` 后，`data.demo` 含演示项目 P/Q、订单 O1/O2、库存、系统在线状态、已到达事件和审批方案。不要把模拟资料说成真实企业接通。facts.updatedAt 是演示源的状态变更时间，不是真实 ERP 同步时间。

后台动作可返回 `{service:{operation,args}}`，宿主调用演示业务系统后把真实回执作为动作结果。可用操作：

- `query`，args `{}`：当前可见业务事实。
- `plan`，args `{orderId:'O1',from:'east',quantity:120,notification:'演示交付通知内容'}`：核实库存后建立待审批方案，不直接执行。
- `execute`，args `{planId}`：只执行已批准的动作；未批准、拒绝、过期或系统失败都不能报成功。以回执 executed/notAuthorized 和更新后的记录为准。
- `facts`，args `{stock?:{local,east},systems?:{erp,notification,events},projects?:{P?:{due?,phase?,blocker?},Q?:{due?,phase?,blocker?}},orders?:{O1?:{due?,quantity?},O2?:{due?,quantity?}}}`（due 为 YYYY-MM-DD）：变更演示资料，验证判断是否随事实变化。
- `advance`，args `{minute:0..60}`：推进演示时钟，只能前进。后续事件在到达前不可见；外部事件来源中断不代表 PA 主对话断线。
- `event_update`，args `{id,active,text?,origin?}`：更正/撤回已到达的事件，或改变来源归属；相同 origin 不能当成多条独立证据。

例如读取动作：`({args})=>({service:{operation:'query',args:{}}})`。改变资料/方案/执行等动作必须声明 write:true。**没有 approve 操作**：真实用户在平台提供的审批区选择两项、仅调拨、仅通知或驳回，生成代码无法自行批准。告诉用户在哪里批准，批准后再提交 execute。

事件结果不是模型答案库。模型要按当时能查到的资料判断、引用来源并说明冲突与缺失；不要把原型中 H+39 的结论提前带入 H+18。地图/列表/详情引用这些相同对象和来源，UI 选择保存于 state 后供本轮输入使用。

平台返回的 `data.operations` 是当前数据源最近 20 次写动作调用结果，包含 requestId、固定 binding、actor、time、status，以及失败的 error；演示执行还带 planId。它由平台持久记录，失败后也可查询；更早记录可用 mod_data_read 的 operationRequestId 定位。succeeded 仅表示该次调用成功，方案/审批/执行状态仍以对应业务记录为准；不要根据“已提交”或缺少成功回执编造失败原因。

记录标识只在自己的 dataSource 和数据范围（data.scope）内有效。正式数据与不同草稿预览互相独立，不同演示数据源也有独立时钟；同名对象不能跨场景合并成同一航迹或事件链，只有同源且同范围的面板才可直接联动。

预设事件源在时钟跨过 22 / 29 时断源 / 恢复，其余推进保留已注入的连接状态。事件源最后成功同步在 facts.lastEventSync（at、minute）；中断时保持此前值，普通缓存查询不会刷新它。facts.updatedAt 是资料变更时间，不等于源成功同步时间。未记录的同步时间显示未知。
