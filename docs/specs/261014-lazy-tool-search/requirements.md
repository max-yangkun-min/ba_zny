# 需求

本期完整解决 #3570。

1. 执行开始时只注入 lazy 来源名称和说明，不列工具或 schema，不连接 MCP。
2. 模型仅使用 lazy_tool_search 与 lazy_tool_run；search 全局返回命中工具完整 schema，实际发现失败整体报错。
3. 同一执行内复用成功目录，失败不缓存；下一执行重新发现，不提供 list/inspect 或 lazy refresh。
4. lazy-only 创建、配置更新、REST refresh 不发现；eager/eager_tools 发现、冻结目录、tool list 与 refresh 保持。
5. 搜索排除当前直接加载的 eager，保留其预算溢出工具；执行仍做最新身份、工具可见性和参数校验。
6. 根/子执行、SDK、PA、内置 Skill 和 CLI 指引贯通；沿用普通工具结果的流式/历史投影。
