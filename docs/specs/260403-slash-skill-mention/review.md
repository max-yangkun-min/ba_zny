# 审查结论

## 已修复问题

### 1. 空会话禁用逻辑失效

- 文件：`web/apps/web/src/components/session/SessionDropdown.tsx`
- 类型：Bug / 边界条件
- 问题：原实现使用 `_freshSessions` 判断“当前会话是否为空”。该集合只在新会话首轮历史加载前短暂存在，历史返回空数组后会被移除，导致仍为空的会话重新允许“新建会话”，无法满足“空对话禁用新建”要求。
- 修复：改为直接基于当前激活会话的消息数量判断是否为空，只要当前会话还没有消息，就持续禁用“新建会话”。

### 2. 技能命令识别范围过宽

- 文件：`web/packages/core/src/components/chat/ChatInput.tsx`
- 类型：Bug / 逻辑错误
- 问题：原实现会扫描整篇编辑内容中的第一个 `skillMention`，即使该 mention 出现在正文中间，也会在发送时触发 `transformSlashCommand()`。这会把普通正文里的 `/skill` 错误改写成技能调用。
- 修复：新增仅识别“前导 skill mention”的扫描逻辑，只有当技能 mention 位于输入起始位置时才执行 slash command 转换。

## 安全检查

- 未发现本次变更引入新的注入、XSS 或敏感信息泄露问题。

## 性能检查

- 未发现确定性的 N+1、内存泄漏或明显的不必要重复计算问题。

## 验证

- 已人工复查受影响调用链与状态来源。
- `pnpm typecheck`：失败，受仓库现有 TypeScript 配置与当前环境不兼容影响。
- `pnpm lint`：失败，受仓库现有 Biome 配置版本与当前 CLI 版本不匹配影响。
