# 实施计划

- [ ] 1. 沙盒转换引擎(preview_engine)
  - 在 `host/src/blade_agent/host/preview_engine_source.py` 以字符串常量形式承载引擎脚本(置于 `host/` 顶层,非 `tool_host/`)
  - CLI 形态:`--in --out --kind --pages --dpi`,产出 `page-001.png...` + 一行 JSON 元数据到 stdout
  - PDF 路由:pymupdf 逐页 `get_pixmap`,复用页码语义(从 1 开始)
  - office 路由:`soffice --headless --convert-to pdf` → pymupdf;Excel 转换前设置适应页宽/横向避免散页
  - html/url/markdown/code 路由:markdown→HTML(pandoc/markdown)、code→pygments 高亮 HTML;统一交 playwright chromium 整页截图
  - 数量上限:默认前 8 页、硬上限 20,截断需在元数据标注
  - _需求:1, 2, 3_

- [ ] 2. PreviewToolProvider(host 工具)
  - 新增 `host/src/blade_agent/host/tool_host/preview_ops.py`,实现 `ToolProvider` 协议
  - `list_tools()` 返回 `Preview` 的 `ToolSpec`(参数 `path`/`url`/`pages`/`kind`,description 写清触发场景)
  - `call_tool()`:`resolve_tool_path` → classify → 图片直接 `resize_image` 返回;其余 `write_file` 同步引擎(幂等)→ `command_runner` 在沙盒运行 → bind mount 读回 PNG → `resize_image` → base64 → `extra_content`
  - 复用/抽出 `_artifact_helpers` 的 `resize_image` 与页码解析;按需新增 `pack_images_as_data_urls()`
  - 清理临时 `.blade/pv_*` 产物
  - _需求:1, 2, 3, 5_

- [ ] 3. 多模态降级与错误处理
  - `tool_result_image_mode=="disabled"` 只回文本;纯文本模型回占位说明(复用现有多模态策略)
  - soffice/chromium 失败、文件损坏、超时 → 可读错误 + 清理半成品
  - 路径越界拒绝;错误信息经 `scrub_host_path` 脱敏
  - _需求:4, 6_

- [ ] 4. 引擎装配与注册
  - 在 `_engine_runtime.py:_register_builtin_providers()` 的 `FileSystem` 分支旁注册 `PreviewToolProvider`,传入 `command_runner` 与 `tool_result_image_mode`
  - 模式白名单:executing 默认带上;planning 只读白名单显式加入 `file:Preview`
  - 确认其不进 `pause_on_tools`(免审批)
  - _需求:1, 4, 5_

- [ ] 5. 沙盒镜像依赖
  - `docker/sandbox-images/default/Dockerfile`(及 `dotnet-sdk` 派生)构建期 `playwright install --with-deps chromium`
  - 确认 pandoc 在位、补 `pygments` 进 requirements;确认中文字体(已 fonts-noto-cjk)
  - 重建并冒烟:各类型各跑一次
  - _需求:2, 5_

- [ ] 6. 测试
  - 引擎单测:样例 pdf/docx/pptx/xlsx/md/html/code → 断言 PNG 数量与元数据;页码边界与截断告知
  - Provider 单测(假 command_runner/file_system):`extra_content` 结构、降级路径、越界报错、脱敏;类型路由与 `kind` 覆盖
  - 复用 `tests/test_sandbox_skill_mount.py` / `tests/test_host_execution.py` 夹具风格
  - _需求:1, 2, 3, 4, 6_

- [ ] 7. 文档与行数检查
  - 更新 CLAUDE.md / 工具说明,登记 `file:Preview`
  - 确认 `preview_ops.py` 与引擎脚本均 < 1500 行(CI 强制),超出则拆分
  - _需求:全部_
