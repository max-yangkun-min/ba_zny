# 实施计划

- [x] 1. 后端：新增文件上传接口
  - 在 `sessions.py` 添加 `POST /{session_id}/upload/{dir_path:path}` multipart 上传端点
  - 使用 `UploadFile` 接收文件，校验非空、路径安全、大小限制
  - 同名文件直接覆盖
  - 确保 `read_file` 接口对 Excel 文件返回 `FileResponse`（补充 MIME 类型）
  - _需求：需求 1_

- [x] 2. 前端 API 层：新增 uploadFiles 函数 + PreviewTarget 扩展
  - `sessions.ts` 新增 `uploadFiles()` 使用 FormData 上传
  - `ui-store.ts` 的 `PreviewTarget.type` 联合类型新增 `"excel"`
  - _需求：需求 1, 需求 3_

- [x] 3. 前端 UI：FileTree 上传按钮 + 下载按钮
  - `LeftPanel.tsx` 工作区标题行右侧添加上传图标按钮
  - `FileTree.tsx` 暴露 `expandedDirs` 供上传按钮获取目标路径
  - `FileTree.tsx` 的 `FileNode` 添加 hover 下载按钮
  - 上传完成后 invalidate file-tree queries 刷新
  - _需求：需求 1, 需求 2_

- [x] 4. 前端：Excel 预览组件
  - 新建 `ExcelPreview.tsx`，从 multi-agent 迁移核心逻辑
  - 安装 `exceljs` 和 `xlsx-js-style` 依赖
  - `open-file.ts` 新增 Excel 扩展名路由
  - `PreviewPanel.tsx` 新增 ExcelPreview 懒加载和 case 分支
  - _需求：需求 3_
