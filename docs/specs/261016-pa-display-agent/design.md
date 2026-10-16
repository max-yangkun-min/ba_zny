# 工作展示智能体设计

## 所有权

PA Solution 增加 display 角色。conversations 显式 role，旧数据按 task_id 一次回填 main/worker，并调整唯一索引。现有 main()、业务调度、头像、Debug 会话目录只消费 main/worker；display 单独保留。所有角色同用户、同 chat_group_id，BA 的分组工作目录与用户沙盒提供同一 workspace，用户技能源沿同用户正常链，不复制历史。

PA 新增 work_records（业务变化日志）、work_activities（Markdown 与引用）、display_state（成功游标与当前批次）。日志由用户消息/发布消息、任务变化、工具 description/status 的实际变化写入；不从 Debug id 推导游标，不因流式 token 重复写同一工具状态。内部身份仅用于来源验证，不进入模型资料。启动仅建表，不全量补旧记录。

## 上下文与工具

ContextAttachment 增加可选 update_format=snapshot/diff。声明该字段的条目独立投影为 session 级文本 Context，以附件 ID 为稳定 key；原附件行为保留。目录只传 ID/标题/状态，主动提供最近 50 项和总数，更多可按关键词/任务引用分页查询；用户活动列表保留最近 100 项。目录以稳定 key 使用 diff；批次以 batchId + 分段序号作为来源 key 使用 snapshot，同批重试去重，不同批次是增量历史而非覆盖同一个分段集合。源提供完整内容，Projector 负责计算 diff/无变化跳过/压缩后补全。SDK 校验、Python Socket schema、Go 队列规范化与 runner 同期接通；REST 历史和流式仍保存原资料结构。内部传输用 JSON，模型正文读 Markdown。

展示工具：query_work_records 按活动/业务消息/任务/步骤引用读取详情；update_work_activities 批量创建/覆盖活动并确认本批。活动保存消息、任务、步骤、文件引用，owner 校验；同 requestId 幂等。一次提交与游标推进同事务。状态依据真实任务约束，模型不修改执行任务状态。文件既可关联已发布附件，也可显式读取同用户源会话文件并保存为 PA 附件，不向聊天重复发布。

会话禁用命令/写文件/派生/流程/网络及 lazy 执行入口，只保留只读文件/技能能力与两个 MCP 工具。现有 Go 动态安装 lazy 定义未遵守 Python 过滤后的工具集；本期补齐禁用列表在 runner spec 与动态定义安装/执行校验的贯通，避免 display 绕过限制。非 PA 的同一禁用语义也生效。

## 时序

Engine 原有 3 秒调度 tick 检查新记录；有业务消息/任务终态且主会话空闲时合并等待约 5 秒；持续运行 90 秒可观察一次。记录为空不连接 display。先冻结批次上界、持久化命令和 Context，然后沿现有 prepared send 可靠投递。展示运行时不创建另一批；运行中新增日志留下一批。失败重用未确认批次，间隔至少 60 秒，更新成功后推进到冻结上界；Context 注入本身不确认业务处理。

display 的记录、状态、工具提交不生成 work_records。reset 先删除批次、活动、日志并退役旧展示会话，工具来源校验防止旧调用回写。服务重启保留命令与批次；shutdown 不丢在途业务命令。

## 展示

snapshot 包含工作目录摘要，详细 Markdown/步骤/产物按点击查询。未被活动关联的原任务作为列表后备显示，原任务控制保持。活动详情左侧读取真实步骤，右侧固定 Markdown + 文件预览/下载；消息和文件引用权限归 PA，禁止模型生成任意 HTML。更新产生正常 state 事件并刷新详情。

## 验证

回归聚焦日志原地状态变化、线性顺序、批次边界、跨用户引用、提交重试、重启/重置及禁用工具路径；PA typecheck/build、现有测试、Go Context/队列/dispatcher 测试，Python schema 定向测试。真实 BA/浏览器接线证据在 verification.md 登记；未验证不标完成。不发版、不部署、不新增配置开关，不自动补整理全部旧历史。


## 预览验收后的批次重唤醒修正（#3703）

真实模型未提交工具而结束时，同一业务批次会在 60 秒后重新唤醒。目录继续使用稳定 Context source，允许 Projector 去重；冻结的观察记录保持相同逻辑 source，每次新唤醒仅更新投递标记，使 Projector 以新的快照替代旧快照，主动重新提供该批完整记录，避免无变化去重后模型把新指令误当成没有资料的新批次。业务 batchId、through 与待确认游标保持不变；同一 command 的可靠网络重试复用已持久化附件，仍保持幂等。只有成功保存工具能推进业务游标。

Skill 明确主助手的实质文本回答也是工作成果，并要求每批实际取得提交工具回执。新唤醒要求重新读取 Skill，避免沿用已误读的方法。此修正不新增工作流、状态位或环境变量。
