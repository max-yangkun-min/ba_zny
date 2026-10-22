# PA 文件预览修复（#3877）

范围：生成内容页的 Markdown/HTML 缩略图，以及聊天附件和全屏文件预览的 Markdown 排版。

- Markdown 按 MIME 或 `.md` / `.markdown` 识别，缩略图沿用可见时加载、2 MB 上限、共享查询缓存和失败退回图标。共享现有 react-markdown + remark-gfm 渲染器，不解析原始 HTML。
- 文档样式限定 `.preview-markdown`，采用居中 860px 阅读栏、响应式留白，补齐标题、引用、列表、表格与代码块间距；聊天正文保持原样。
- 线上浅绿色幻灯片 `#stage` 固定 1280×720，通过脚本设置 `translate(-50%,-50%) scale(...)`。原缩略图禁用脚本，画布只剩 `left:50%;top:50%`，因此只看得到角落。HTML 缩略图复用完整预览的 `htmlPreviewDocument` 与 `sandbox="allow-scripts"`，让产物自身计算布局，不猜测 DOM 或改写用户样式。
- 安全边界与完整预览一致：不加 allow-same-origin，保持 opaque origin；CSP 禁止 connect、frame、object 和 form action，脚本不能访问父页面 DOM/cookie。与完整预览一样允许已有 CDN 资源；离线 HTML 本身无需联网，外链资源不可达时按原文降级。

不改存储、数据库、API、SDK、发布镜像，不新增依赖或配置。图片保持居中 cover，明确绝对定位，避免网格 intrinsic size 参与缩略图尺寸计算。

验证：类型检查与生产构建；Markdown 类型识别和安全渲染回归；浏览器以线上真实幻灯片检查缩略图画布居中，检查桌面与窄屏 Markdown 排版。

验收记录：PA 类型检查、生产构建和 173 个测试通过；新增文件 lint 通过，现有 App/Artifacts 的全文件 lint 存在既有告警。Playwright 使用线上浅绿色 HTML 验证：缩略图内部 viewport 1032×645，画布边界 (0,32.25,1032,580.5)，水平/垂直中心一致；Markdown 卡片可见标题/表格，正文阅读栏不超过 860px，390px 窄屏无页面横向溢出。
