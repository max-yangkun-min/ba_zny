# 这些准则来自什么

以下是具体案例的证据和推论，不要求每次设计重读历史，也不将案例中的技术方案推广到无关项目。记录于 2026-09-10；issue 正文可能继续变化，以关联代码和验收证据核实当前状态。

## #2201：工作分解被放大成 PR 分解

[Go 迁移总方案 #2201](https://github.com/blade-hq/blade-agent/issues/2201) 虽然主张完整链路迁移，阶段 1 的历史链仍连续拆成读取、类型、builder 两部分、bridge、handler、切流。比如 [#2210](https://github.com/blade-hq/blade-agent/issues/2210) 只定义投影类型并明确不实现 builder。

这些工作步骤可以有顺序和边界；问题在于将每一步默认变成独立 PR，会反复支付上下文建立、接口协调和 review 成本，用户价值要等后面的步骤才出现。不能据此声称所有基础设施任务都不该独立，也不能从 issue 数推算未经统计的成本倍数。

**采用的准则：** 子任务/commit 与整体 PR 是不同维度；文件数、行数不直接决定 PR 数。大型路线图按近期范围细化，不提前生成几十个会腐烂的实现任务。

## #2270：有基础实现不等于完整功能

[Agent Plugins / MCP Apps #2270](https://github.com/blade-hq/blade-agent/issues/2270) 最后由 [#2538](https://github.com/blade-hq/blade-agent/issues/2538)、[PR #2543](https://github.com/blade-hq/blade-agent/pull/2543) 统一收尾。[#2287](https://github.com/blade-hq/blade-agent/issues/2287) 的收尾说明明确：MCPAppToolCalls 基础类已存在，但生产 Server/BladeClient/SDK 接线仍待完成。

**采用的准则：** 每个能力写清调用入口、消费者和可见结果；非目标不能把完成目标必需的链路排除。已关闭子项仍纳入整体组合验证，不根据关闭率宣称功能完成。真实浏览器与 sandbox 的交互结果要有对应证据。

## #2539 / #2544：明确要求也会在实现中丢失

用户明确选择 [#2539](https://github.com/blade-hq/blade-agent/issues/2539) 的三个子项各一个 commit，整体在 [PR #2544](https://github.com/blade-hq/blade-agent/pull/2544) 交付。这是有意的组织方式，不能再将“合成一个 PR”本身归为质量缺陷。

后续 [#2546](https://github.com/blade-hq/blade-agent/issues/2546)、[修复 PR #2547](https://github.com/blade-hq/blade-agent/pull/2547) 记录了六处可复现问题。其中：

- [#2540](https://github.com/blade-hq/blade-agent/issues/2540) 明确要求 AskUser 续跑不 load、失败保留旧值、压缩恢复冻结完整状态。实现仍出现空集合重新加载、失败后恢复丢失旧值、残留 patch 被误认为完整基线。
- [#2542](https://github.com/blade-hq/blade-agent/issues/2542) 明确要求同卡片串行提交，实际并发与 CAS 重试仍造成倒序覆盖。
- 同时提交文本与结构化内容的组合没有被明确展开；来源数限制由实现引入，却在读取时静默截断。前者提示应核对协议输入组合，后者提示应审核实现自行增加的限制。

**采用的准则：** 硬性不变量置前、关键组合列为验收、实现与证据逐项对应。改进文档的可核验性，不把要求无限写长；也不把需求已明确但未落实的问题解释成“需要更多 spec”。不能仅凭最终代码判断开发 AI 的整体能力或完整失败原因。
