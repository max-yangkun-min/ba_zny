# Codex 对抗性审查记录

## 输入

Codex 阅读 requirements.md + design.md + 相关源码（bash / file_ops / prompt / chat / _engine_helpers / skill / manager），从 API 形状、边界语义、调用点覆盖、提示词文案、风险漏项 7 个维度审查。

## 意见与处置

| # | 严重度 | Codex 意见 | 处置 | 理由 |
|---|---|---|---|---|
| 1 | blocker | 提议 `WorkspacePathResolver(user_workspace, sandbox_enabled)` 对象绑定，prompt 只吃 display string | **拒绝 Resolver 对象，保留函数式 facade** | prompt.py 本来就只接收 display string，不做 resolve；调用方（chat/_engine_helpers）有 `user_workspace`，用 `to_display_cwd()` 足够。引入 Resolver 对象会扩大改动面、破坏现有函数签名风格 |
| 2 | major | `to_display_cwd` 再走 `resolve_tool_path` 重复 realpath；`_display_cwd` / `_cwd_differs` 平行逻辑应收敛到 `ResolvedWorkspacePath` | **采纳**：`to_display_cwd` 简化为轻量实现（不重做 realpath，直接基于 session_dir + 可选 relative）；`bash._display_cwd` 删除，payload 用 `ResolvedWorkspacePath.as_display()`；`_cwd_differs` 改为比较 `ResolvedWorkspacePath` 实例的 `as_host_path()` | 减少 realpath 系统调用，消除平行逻辑 |
| 3 | major | 调用点清单漏了 `file_ops._validate_planning_write_path`（第 191 行） | **采纳**：补入清单 | 否则会出现一半 `PathOutsideWorkspaceError` 一半裸 `ValueError`，`except` 链不一致 |
| 4 | blocker | 图片附件路径（chat.py:183-199）现状严格（禁绝对路径 + 禁 `..`），迁移到 facade 会放宽边界 | **采纳**：**chat.py 图片附件路径保持原有严格解析逻辑，不走 facade**。从迁移清单中移除 | facade 语义是"只要最终路径在 workspace 内"，与图片附件"markdown 内嵌相对路径"的严格语义不兼容。业务语义差异应保留专用解析器，不强行统一 |
| 5 | major | 提示词文案"建议绝对路径"和"相对路径也兼容"自相矛盾 | **采纳**：重写为"文件工具路径优先使用相对路径；Bash 的 `cwd` 参数如需切换可用绝对路径"，不再鼓励绝对路径作为默认 | 保持单一主推规范，LLM 更易遵循 |
| 6 | major | skill.py `_session_workspace` 有 `context.cwd` fallback，不应断言不受影响 | **不采纳**：该 fallback 只在 resolver 未配置时启用（已打 logger.debug 警告），属于遗留容错，不涉及用户输入路径解析。本 PR 保持不动，保持作用域聚焦 | 如后续需要收紧 fallback，单独开 issue |
| 7 | minor | `frozen dataclass` 默认 `__eq__/__hash__` 会按 `(_host_path, _user_workspace)` 比较，后续被拿去做 cache key/集合元素容易误用 | **采纳**：`@dataclass(frozen=True, slots=True, eq=False)` 并显式 `__hash__ = None` | 避免非预期的值语义与哈希误用；需要比较时显式比 `as_host_path()` |

## 结论

整体方案可行。采纳 5 条意见（2/3/4/5/7），拒绝 1 条（#1），保留作用域（#6）。
