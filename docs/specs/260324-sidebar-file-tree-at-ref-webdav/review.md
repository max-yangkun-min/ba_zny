# 代码审查结论

## 审查范围

- `git diff` 中的全部代码变更
- `git status -u` 中新增的以下文件：
  - `web/apps/web/src/components/session/SessionDropdown.tsx`
  - `web/apps/web/src/components/workspace/FileTree.tsx`
  - `web/apps/web/vite-plugins/webdav-dev-plugin.ts`
  - `web/apps/web/src/lib/webdav-config.ts`
  - `web/apps/web/src/stores/config-store.ts`
  - `web/packages/core/src/components/chat/extensions/file-mention.ts`
  - `web/packages/core/src/components/chat/FileCompletionMenu.tsx`

## 已修复问题

### 1. 配置状态变更会重复重建 Socket 连接

- 位置：`web/apps/web/src/main.tsx`
- 类型：Bug / 性能 / 竞态
- 问题：`useConfigStore.subscribe` 会在 `loading`、`initialized` 等任意状态变化时触发 `setSocketBaseUrl()`，导致 socket 被重复销毁并重建，可能引发当前订阅丢失、流式消息中断和不必要的重连。
- 修复：仅在解析后的 `backendUrl` 实际变化时才更新 API base URL 和重建 socket。

### 2. 切换会话后旧会话文件预览可能串入当前会话

- 位置：`web/apps/web/src/components/workspace/FileTree.tsx`
- 位置：`web/apps/web/src/components/preview/FileBrowserFab.tsx`
- 位置：`web/apps/web/src/components/preview/open-file.ts`
- 类型：Bug / 竞态
- 问题：文本文件预览是异步请求，用户在请求返回前切换会话时，旧会话的预览结果仍会写入全局预览面板。
- 修复：为文件预览增加会话有效性检查，仅当当前会话未变更时才推送 artifact。

### 3. 文件补全菜单重复请求目录

- 位置：`web/packages/core/src/components/chat/FileCompletionMenu.tsx`
- 类型：性能
- 问题：Tiptap suggestion `items` 已经执行一次目录查询，菜单组件内部又根据相同 query 再发起一次 `listDir`，导致每次输入 `@` 查询都会重复请求。
- 修复：菜单直接消费 suggestion 传入的 `items`，移除组件内重复拉取逻辑。

### 4. WebDAV 开发插件对 PUT 请求体未设上限

- 位置：`web/apps/web/vite-plugins/webdav-dev-plugin.ts`
- 类型：安全 / 性能
- 问题：`readBody()` 会把整个请求体无上限读入内存，开发环境下仍可能被超大请求触发内存放大。
- 修复：增加 1 MiB 请求体大小限制，超限返回 `413 Payload Too Large`。

## 复查结果

- 本次审查范围内未发现新的未修复阻断问题。

## 验证

```text
$ cd web && pnpm typecheck
packages/core typecheck: Done
apps/web typecheck: Done
```

```text
$ cd web && pnpm lint
Biome 配置文件当前存在既有错误，命令未能执行完审查：
- `biome.json` 使用了未知键 `files.includes`
- `biome.json` 使用了未知键 `assist`
```
