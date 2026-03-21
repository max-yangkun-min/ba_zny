# 实施计划

- [ ] 1. 提取共享的 `openFileInPreview` 工具函数
  - 在 `web/apps/web/src/components/preview/open-file.ts` 中创建 `openFileInPreview` 函数
  - 包含文件扩展名到 PreviewTarget 类型的映射逻辑（image、pdf、markdown、html、file）
  - 包含图片/PDF 的 URL 构建和文本文件的 API 内容获取
  - _需求：需求 3_

- [ ] 2. 重构 `PhaseFileList` 使用共享的 `openFileInPreview`
  - 修改 `PhaseFileList.tsx`，将 `handleFileClick` 替换为调用 `openFileInPreview`
  - 删除 `PhaseFileList` 中的重复类型推断逻辑
  - 确保行为与重构前完全一致
  - _需求：需求 3_

- [ ] 3. 实现 `FileBrowserFab` 组件
  - 创建 `web/apps/web/src/components/preview/FileBrowserFab.tsx`
  - FAB 按钮：文件夹图标，absolute 定位在右下角
  - Popover：使用 React Portal 渲染到 body，通过 getBoundingClientRect 定位
  - 点击外部关闭 Popover
  - 无 session 时不渲染按钮
  - Session 切换时关闭 Popover
  - _需求：需求 1_

- [ ] 4. 实现递归文件菜单
  - 在 `FileBrowserFab.tsx` 中实现 `FileMenu` 递归组件
  - 根目录加载：Popover 打开时调用 `listDir(sessionId, ".")`
  - 文件夹 hover 展开子菜单（带 150ms 延迟防抖）
  - 子菜单默认向左展开，空间不足时翻转
  - 文件/文件夹图标区分
  - 加载状态和错误状态处理
  - 点击文件调用 `openFileInPreview` 并关闭 Popover
  - _需求：需求 2, 需求 3_

- [ ] 5. 集成到 `PreviewPanel`
  - 在 `PreviewPanel.tsx` 中引入 `FileBrowserFab`
  - 将 FAB 放在内容区域右下角（与预览内容叠加）
  - 传入当前 session ID
  - _需求：需求 1, 需求 4_
