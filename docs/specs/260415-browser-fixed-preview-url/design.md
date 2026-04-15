# 技术设计

## 概览

本次需求完全复用现有前端链路实现：

1. **配置持久化**：继续使用 `frontend_config/settings.json` + `localStorage` 双写策略。
2. **右侧预览页签**：继续使用 `useUiStore().artifacts` 作为预览 tab 数据源。
3. **网页展示**：继续使用已有 `PreviewTarget.type = "url"` 和 `IframePreview` 组件。

整体不新增后端专用接口，也不改动会话协议。

```mermaid
flowchart LR
  A["设置弹窗"] --> B["ConfigStore.saveConfig"]
  B --> C["webdav-config.ts"]
  C --> D["frontend_config/settings.json / localStorage"]
  D --> E["ConfigStore.browserUrl"]
  E --> F["RightPanel effect"]
  F --> G["UiStore.upsertArtifact(固定网页)"]
  G --> H["PreviewPanel 标签页"]
  H --> I["IframePreview"]
```

## 设计决策

### 1. 配置模型扩展

- 现状：`FrontendConfig` 只有 `backendUrl`
- 方案：新增 `browserUrl: string`
- 原因：这是前端本地偏好，天然属于现有前端配置文件，不需要进会话数据表或后端业务 API

### 2. 标签注入时机

- 触发条件：当前会话存在聊天消息，且 `browserUrl` 为有效绝对网址
- 注入位置：`web/apps/web/src/components/layout/RightPanel.tsx`
- 原因：
  - 这里同时能拿到当前会话、聊天消息和右侧预览状态
  - 不需要侵入 socket 收发逻辑
  - 对历史会话和新会话都天然生效

### 3. 避免打断用户当前视图

- 新增 `UiStore.upsertArtifact(target, { reveal, activate })`
- 固定网页标签使用 `reveal: false, activate: false`
- 原因：需求只要求“右侧预览区域会有一个标签页”，不要求每次自动切到该标签；这样不会抢走用户正在看的规划或文件预览

### 4. 去重与更新

- 固定网页标签使用稳定 key：`__fixed_browser_preview__`
- 修改网址时：同 key 覆盖更新
- 清空网址时：按 key 删除

## 影响文件

| 文件 | 改动 | 说明 |
| --- | --- | --- |
| `web/apps/web/src/lib/webdav-config.ts` | 修改 | 配置结构新增 `browserUrl`，补齐读写归一化 |
| `web/apps/web/src/stores/config-store.ts` | 修改 | store 新增 `browserUrl`、统一保存配置 |
| `web/apps/web/src/components/layout/GlobalHeader.tsx` | 修改 | 设置弹窗新增“浏览器固定网址”输入项 |
| `web/packages/core/src/stores/ui-store.ts` | 修改 | 新增静默 upsert / 按 key 删除 artifact 能力 |
| `web/apps/web/src/components/layout/RightPanel.tsx` | 修改 | 在有聊天内容时注入固定网页标签 |
| `tests/test_server_frontend.py` | 修改 | 扩展前端配置持久化测试，覆盖新字段 |

## 关键实现细节

### 配置归一化

- `browserUrl` 允许为空字符串
- 保存时统一 `trim()`
- 注入预览前再做 `new URL()` 校验，避免把非法字符串塞进 iframe

### 右侧标签行为

- 若当前会话还没有聊天消息，不创建固定网页标签
- 若已经有聊天消息且配置有效，则确保存在一个固定网页标签
- 若用户关闭该标签，只要条件仍成立，后续渲染会重新补齐；这符合“开始聊天后始终有固定网页标签”的产品预期

## 测试策略

### 自动化验证

1. Python：
   - `tests/test_server_frontend.py`
   - 验证 `browserUrl` 能随前端配置一起持久化
2. Web：
   - `pnpm typecheck`
   - 确认新增 store 字段、UI 调用和 artifact 操作类型正确

### 手动验证

1. 打开设置，输入固定网址并保存
2. 新建会话，发送第一条消息
3. 观察右侧预览区域出现固定网页标签
4. 修改固定网址后确认同一标签更新
5. 清空固定网址后确认标签移除

## 风险与限制

1. 某些外部网站会通过 `X-Frame-Options` 或 `Content-Security-Policy: frame-ancestors` 禁止 iframe 嵌入，这类网站即使配置成功，也可能无法正常显示。
2. 固定网页标签属于前端本地偏好，不会随会话同步给其他用户或其他设备。
