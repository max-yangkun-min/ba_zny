# PA 复用 BA 文件预览

## 问题和范围

PA 的消息附件、目标文件、工作成果和成果库共用文件预览，但原先只有 HTML、图片、Markdown 和文本能直接打开。用户要求把 BA 的各种文件预览移植到 PA。

本次覆盖 PDF、音视频、CSV/TSV、Excel、DOCX、PPTX 和 SQLite；保留原有类型与下载入口。不增加编辑能力，不移植 BA 的会话 diff、工具卡片、网页浏览器和文档协同编辑，这些不是独立附件格式。旧版 PPT 与浏览器不支持的媒体保留明确的下载提示，沿用 BA 的格式限制。

## 所有权和选择

- 通用渲染器从 BA Web 移至私有 `@blade-hq/ui/previews/*`，BA 原路径保留薄适配，PA 不导入 BA 内部代码。CSV 原有测试继续通过同一导出验证共享实现。
- 网络鉴权归宿主：BA 适配器继续使用公开 SDK 的 `apiFetchResponse`/`apiFetch`，PA 使用自身同源文件接口，不把 PA cookie 发给 BA。
- 按扩展名识别存量附件，兼容现有 `application/octet-stream` 元数据；不迁移、不改写用户文件。新增预览无需重新生成历史产物。消息实时和历史、目标及成果库都消费同一 `FilePreview`。
- Office 等渲染器均使用独立动态 import，关闭预览时不加载重库。切换文件保留预览外壳，内容区局部等待；加载失败显示下载入口。
- HTML 继续使用 PA 现有 opaque origin sandbox 与 CSP。Office 继续由现有本地依赖解析，不接入在线 Office 服务。DOCX 使用禁止脚本和外部资源的 iframe，只有宿主渲染器有权写入该文档；PPTX 生成的幻灯片放在同时禁止同源权限的 iframe 中，避免 Office 附件中的链接和样式进入宿主 DOM。

## 服务边界

PA 文件是独立保存的副本，不能转用 BA 会话路径接口。新增 `/api/files/:id/media` 和 `/api/files/:id/sqlite`，均先校验 PA 登录及文件所有者，返回的路径只由已授权文件记录生成。原下载接口保持 attachment 与 CSP。

媒体接口仅允许音视频 MIME，支持单个 HTTP byte range，非法范围返回 416，不把大视频整体读进前端内存。

SQLite 在 worker 中以只读方式打开副本，禁用可信 schema，只能选择已列出的普通表，表名按标识符转义，每次最多 50 行。整数转字符串避免精度丢失，二进制显示大小。worker 有时间与堆内存上限；读取失败不修改原文件。SQLite 预览不允许任意 SQL，不影响 PA 自己的业务数据库。

## 代价和未选方案

复制 Office 组件会留下两份渲染逻辑；直接引用 BA 源码会耦合鉴权和内部别名。共享私有 UI 子路径能保留行为而不扩大公开 SDK 的导出或协议。代价是 UI 包声明这些既有渲染依赖，但只有消费预览子路径时进入浏览器产物。

## 验收

1. 各入口使用同一预览，存量通用 MIME 文件按扩展名识别。
2. Office 和表格显示内容，SQLite 可选表、分页和查看结构，PDF 和媒体能打开；未知格式继续下载。
3. 未登录返回 401，他人文件返回 404；SQLite 查询前后文件字节不变；媒体 Range 返回正确的片段及响应头。
4. PA、共享 UI 和 BA 类型检查，相关预览测试及 PA/BA 生产构建通过；检查构建入口静态依赖不包含 Office 重库，并在浏览器核查冷启动和首次打开预览。

## 验证记录

- PA `build`、共享 UI 与 BA `typecheck` 通过；BA 生产 `build` 与 `check-first-screen-size.mjs` 通过，首屏闭包无 Office 重库。
- BA 前端全量 174 文件 / 1114 用例通过；移除 SQLite 宿主上下文依赖后，CSV 和新增 SQLite 独立宿主用例共 8 项通过。
- PA 附件分类、归属隔离、SQLite 只读/分页/标识符、大整数、音视频 Range 和现有成果预览测试共 5 项通过；文件分类与接口回归另在最低支持的 Node 22.13 实际通过。
- 本地生产构建 + Chrome：CSV、Excel 多工作表、DOCX、PPTX、SQLite 选表、PDF、MP4 元数据、隔离 HTML 打开成功，无页面脚本错误；DOCX 框内的 javascript 链接点击后不能运行或改写父页面；1360 和 390 宽度检查 Excel 预览外壳及下载/关闭入口。冷启动只有 4 个脚本请求，不包含 Office 预览；首次打开再加载对应 chunk。
- 未发版部署，未验证桌面壳与 Android 实机；Office 排版、媒体编解码仍受现有解析器和浏览器支持范围限制。
