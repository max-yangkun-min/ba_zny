---
name: trend-pullback
description: 用均线趋势、回踩距离和成交量判断，计算方法全部保存在本策略包。
---
# 趋势回踩观察

计算使用包内 analyze_many，按证券分组批量传入真实日K，逐证券保留结果和错误；同一参数与同一日K只算一次。需要比较多个参数时分别记录参数与结果，已有足够依据时及时保存产物并正式提交，不重复计算相同条件。

通过 read_research_context 读取冻结输入与实际能力目录。使用输入中指定的证券；否则查询所选分类的行业成员，不按名称跨分类映射。先批量获取，按证券和日期分组，在 Code Mode 中保留原始数据，仅 text 摘要。程序不使用 import，通过本包 Skill MCP 调用计算工具。数据不足、单位不明确或时点不符时如实保存缺口，不编造候选。
历史研究只读取冻结数据集且不晚于cutoff；行业成员、证券退出与权益资料缺失时不能产生历史收益结论。默认人工交易参考，不能自动下单。通过 send_user_message 发布阶段发现，save_artifact 保存表格/报告，以 submit_research 正式交付并固定产物revision和实际datasetIds。
候选表含 code、action、判断依据和关键参数；action=buy仅表示本策略的研究入场信号，不是订单。没有候选时交付no_recommendation；缺关键资料交付insufficient_data，两者区别记录。不以示例、合成样本或静态检查声称真实验证。

## 本包方法
1. 确认冻结输入与能力覆盖
2. 批量获取日K，在程序中按证券分组
3. 调用包内Python analyze，按回踩距离排列候选
4. 提交候选表、条件与风险报告




## 最终信号与原始计算分离

Python analyze 的 buy 仅表示该证券满足单标的条件。对所有满足项按本包方法排序，只保留 maxCandidates 个最终 buy；其余改为 observe 并注明超出候选数。decisionArtifact 指向最终动作表，不能在 action=buy 同时用 selected=否 表达未入选。原始计算表可单独保存，不能作为核算信号表。maxCandidates 的 x-signal-limit:buy 是本策略声明的交付上限，超限提交会被拒绝；不要通过删除参数或改动已发布包绕过。
