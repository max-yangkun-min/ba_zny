# 目标观察与行动设计

基线 ed5afada1；PA 当前 main/worker 执行与 display 整理仍独立。本期不依赖已关闭未合并的 #4007。

## 结构

复用 Goals 领域、goal_events 时间线、tool_receipts 幂等事务、commands 可靠投递与 Engine.reconcile 的真实执行回执。

- observation 事件持久化已核查观察、来源及核查时间，可更新现状摘要；仅 proactive 新工具 goal_observe 写入。
- goal_actions 保存目标、可选来源观察、请求、main 状态/结论及引用。未处理/不采纳不公开；实际委派或 main 提交结果时创建一条 action 时间线事件，后续更新该行动，保留原定位。
- goal_action_tasks 保存 actionId 与 taskId + generation 及该次结果快照。任务后续执行不能覆盖旧结果；追加指令接续未完成的一代时，将原代标为已接续，后续只有显式 actionId 才关联。
- send_to_main 同事务保存行动和 command，Context attachment 正文和 data 包含 actionId 与提示。main 委派/追加显式引用；连接器授权成功属于平台明确续跑原任务，沿当前执行的已有行动关联接续，不依赖模型补传；worker 不传 ID，后端按本次执行查关联。主助手结果 Context 同样携带 actionId 与用途提示。
- main 工具 goal_action_resolve 记录 dismissed/waiting/completed/failed，goal_actions 查询让 main/proactive 可查内部决定及本次结果。最终结论不能在关联执行尚未结束时提交。

内部附件必须说明：actionId 用于把本次行动的实际结果自动写回目标；delegate_task、append_task、提交处理结论时原样传入，无关任务不带，不向用户展示。

## 所有权与失败

proactive 写观察/提请求，main 判断和业务结论，worker 沿用 submit_result，PA 持久化关联及真实回执。多任务行动逐项显示回执，未形成结论不标整体完成。显式停止与 SDK interrupted 都收尾，缺少 submit_result 为失败。目标归档不阻断已有结果。

所有新写入均在现有工具或回执事务中完成；引用验证 owner、goal 和观察类型。不猜最近行动，不自动绑定主会话所有任务，不新增后端业务调度。新表接入 reset。来源使用文本及可选 http(s) URL，不对外请求，支持离线记录来源。旧事件不重写。

目标关联成果汇总新行动结果文件。display 对当前执行显式关联的行动不重复生成 goalUpdates，普通未关联实质工作保留原整理。只有任务、消息和文件引用全部已被行动覆盖才跳过去重；混合新增事实时报错并回滚本批，要求拆出新增进展，不静默丢弃。当前 summary 由观察/main 结论更新，执行状态不覆盖业务现状。

## 验证

PA 构建与相关 proactive/display/workflow 测试；新增领域回归覆盖观察独立发布、工具 hint 与端到端 ID 传递、真实回执写回、generation 接续、幂等、重启、跨用户/跨目标、拒绝/等待/停止和目标归档收尾。浏览器验证时间线卡片与来源/成果；真实模型验收缺口如实记录，不以 mock 冒充。
