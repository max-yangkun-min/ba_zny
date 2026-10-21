# Code Mode 需求

交付范围为 #3660 的 BA 通用执行能力。Trade Advisor 是后续应用消费者，不作为本期验收前置，不重构行情或策略产品。

1. 当智能体搜索 lazy tool 时，结果应包含原始工具标识、稳定的程序名称、输入及可用的输出类型。
2. 当调用 `code_mode_run({code})` 时，应在沙盒中用成熟 TypeScript 检查器完成语法、编译与类型检查；失败时不得执行嵌套工具，并应提供文件、行列、诊断与参数契约。
3. 当显式指定 `force: true` 时，应尝试编译执行，但不能绕过实际工具的 schema、会话身份、权限和取消。
4. 当程序调用平台、插件、Skill 或会话 MCP 工具时，应复用已有领域入口；完整结果留在程序，模型只收到 text 的显式输出及必要错误。
5. 当运行停止时，应取消未完成工具并关闭沙盒进程；已完成动作保留记录与证据。流式与历史应使用同一持久化结果。
6. Python MCP 应复用现有 Skill mcp.json 与依赖启动命令；structuredContent 可用于后续计算。大数据可通过同一沙盒的文件路径传递。
7. 静态、动态、嵌套及类型 import 在任何执行前拒绝，force 不可绕过；外部代码通过 Skill stdio MCP 暴露。
8. 能力按 ba.platform、ba.userSkills、ba.lazytools 分域，名称由实际目录生成，搜索、类型与执行一致。
9. 缺失 outputSchema 为 `Promise<any>`，无需断言即可处理；已有 schema 仍严格检查字段及跨工具传参。
