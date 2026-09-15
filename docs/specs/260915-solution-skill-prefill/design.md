# 技术设计

## 架构

`role.yaml` 的 `prefill_skills` 进入 `BizRole`，Solution Registry 在加载时校验其可见性。创建会话时，该字段与角色配置一同写入 setup snapshot；Skill 正文始终从既有 session Skill snapshot 的 `SkillMeta.md_path` 读取。

Prompt Registry 仍保存应用级固定来源。PromptBuilder 在每次装配时根据当前角色生成动态 `ContextContribution`，每个 Skill 使用独立 source identity：`kind=skill-prefill`、`form=snapshot`、`key=<skill_id>`。这些 contribution 与静态 registry 来源统一排序、加载、trace 和投影，`injection_policy=once` 的历史、压缩、分支恢复和并发唯一性继续由 ContextProjector 与 branch writer 保证。

多个预加载来源共享一次后台读取任务，同一 logical loop 不重复读取。正文包含 Skill id 和用途说明；实际路径与工具命令继续由并存的 catalog 提供。

## 失败与限制

最多声明 16 个预加载 Skill；单个正文上限 20000 字符，总上限 60000 字符。缺失、非宿主可读来源、编码/IO 异常及超限均返回 `Unavailable` error code，不产生已消费状态，也不取消其他来源。只有仍在模型可见历史中的旧正文会在读取失败时保留；已被压缩移出的正文不会仅凭原始历史基线重新注入。后续 loop 可重新读取。

## 验证

针对配置去重、越权校验、独立 source、正文与 catalog 并存及 `once` 策略增加回归测试；既有 Context projector 测试覆盖历史、压缩、分支恢复、失败重试、并发写入和流式/历史投影一致性。

## 非目标

不自动预加载所有可用 Skill，不修改 Skill 安装、搜索和调用命令，不提供摘要预加载，不监听会话期间的 Skill 文件变化。
