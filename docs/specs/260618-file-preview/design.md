# 技术设计文档

> **最终形态变更(2026-06-18)**:经评审,本功能**不做成 host LLM 工具**,改为**内置 skill `文档预览图`**(`core/builtin_skills/builtin/文档预览图/`:`SKILL.md` + `preview.py`),并**收敛范围到 office + pdf + html 三类**(放弃 markdown/code/url/image)。原因:① 转换本就必须在沙盒内跑(soffice/chromium 在沙盒),`blade skill run` 又跨 Bash 边界无法把图片塞进多模态上下文,所以最自然的形态是「skill 渲染出 PNG → Agent 用 `Read` 看」(Read 已支持图片);② 契合项目「host 少注入工具、能力 CLI/skill 化」哲学,省掉 ~350 行 host 壳与一个常驻工具位。下文第 1-7 节描述的 host 工具方案为历史设计,保留备查;实际实现以本注记 + `core/builtin_skills/builtin/文档预览图/` 为准。
>
> **实际调用流程**:Agent `blade skill search/use 文档预览图` → 按 SKILL.md 在 Bash 跑 `python ~/.agents/skills/文档预览图/preview.py --in <文件> --out 预览图/<名> --kind <pdf|office|html> [--pages] [--max-pages] [--dpi]` → 脚本把 `page-NNN.png` 写进 `预览图/<名>/` 并打印一行 JSON 元数据 → Agent `Read` 这些 PNG 让多模态模型看见版面。转换管线(office→soffice→pdf、html→chromium page.pdf、统一 pymupdf 栅格化、Excel 适应页宽)与下文一致,只是从 host 引擎挪进了 skill 脚本。

## 1. 架构概览(历史:host 工具方案)

~~新增一个 host LLM 工具 `file:Preview`,与 `Bash` / `file:Read` 同级常驻在工具清单中,由模型自主调用。~~ 重型转换全部在沙盒内执行,host 侧只做"调度 + 读回图片字节 + 归一化 + 打包成多模态块"。

```
模型发起 tool_call: file:Preview(path|url, pages?, kind?)
        │
        ▼
PreviewToolProvider.call_tool()         [host/tool_host/preview_ops.py]
  1. resolve_tool_path(path) → ResolvedWorkspacePath(host_path, sandbox_path)
  2. classify(path/url) → kind: pdf | office | markdown | html | url | image | code
  3. image 直接走 resize → 返回(无需进沙盒)
  4. 其余:在工作区临时目录里,经 command_runner 在【沙盒】跑统一转换引擎:
        python <engine> --in <sandbox_in> --out <sandbox_outdir> --kind ... --pages ...
        引擎产出 page-001.png, page-002.png, ...
  5. 经 bind mount,host 侧 <host_outdir> 立即可见这些 PNG
  6. 逐张 read_bytes → resize_image → base64 → extra_content[image_url]
  7. 保留 <outdir>=工作区可见目录 `预览图/<源名>/`;返回 ToolResult(output=摘要含保存路径, extra_content=[...], metadata 含 output_dir)
        （引擎脚本放隐藏 .blade/；渲染前先清同名目录、仅失败时清半成品）
```

关键复用(无需重造):

- `_artifact_helpers.resize_image()` —— 1280px 归一化 + JPEG/PNG 选择。
- `_artifact_helpers._parse_pdf_page_indices()` —— `"1-3,5"` 解析,统一页码语义。
- `ToolResult.extra_content` + LLM client 的图片压缩 / 纯文本降级 / `tool_result_image_mode` —— 多模态投递链路原样复用。
- `resolve_tool_path()` / `scrub_host_path()` —— 路径校验与脱敏。
- 工作区 **bind mount**:沙盒写入工作区的文件,host 同路径立即可见(`render_pdf_pages_as_data_urls` 已是直接读 host 路径的先例)。

## 2. 工具接口设计

LLM 可见名 `file:Preview`(provider name `file_preview` / display `Preview`)。

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `path` | string | 是* | 工作区内文件相对/绝对路径。与 `url` 二选一 |
| `url` | string | 是* | `http(s)://` 网页地址。与 `path` 二选一 |
| `pages` | string | 否 | 页码范围,如 `"1-3,5"`;省略则从第 1 页起取默认页数 |
| `kind` | string(enum) | 否 | 显式指定类型覆盖自动识别:`pdf/office/markdown/html/code/image` |

`description`(决定模型何时触发,务必写清场景):

> 把一个文件或网页渲染成页面图片,让你"看见"它的真实版面——PPT 排版、PDF/Excel 图表、扫描件、手写、网页样式、含图排版的文档。当你需要视觉信息而不仅是文字时使用;纯文字内容请优先用 Read。支持 PDF、Word、PPT、Excel、Markdown、HTML、网页 URL、图片、代码。

返回:`output` 为人类可读摘要(类型、总页数、本次返回页数、是否截断、降级提示);`extra_content` 为若干 `{"type":"image_url","image_url":{"url":"data:image/...;base64,..."}}`;`metadata` 含 `{kind, total_pages, preview_pages, truncated}`。

## 3. 类型路由与渲染引擎

**所有非图片输入最终都汇聚成一个 PDF,再由 pymupdf 逐页栅格化**——这样分页、页码选择、DPI 三件事只在 pymupdf 这一处处理。chromium 只承担"HTML→PDF"(headless `page.pdf()`),而非整页截图:整页截图被 `resize_image` 的"最长边 ≤1280px"压缩后会变成又长又窄、无法阅读的条状图;`page.pdf()` 则给出 A4 分页、可选页、清晰可读的版面。

| 输入 | 转换链 | 终端 | 沙盒依赖 |
|---|---|---|---|
| PDF | 直接 | pymupdf `get_pixmap` | pymupdf ✓ |
| Word/PPT/Excel | `soffice --headless --convert-to pdf` | pymupdf | libreoffice ✓ + pymupdf ✓ |
| Markdown | `markdown`→HTML → chromium `page.pdf()` | pymupdf | markdown ✓ + chromium |
| 代码/文本 | `pygments` 高亮 HTML → chromium `page.pdf()` | pymupdf | pygments + chromium |
| HTML 文件 | `file://` → chromium `page.pdf()` | pymupdf | chromium |
| 网页 URL | chromium navigate(`networkidle`)→ `page.pdf()` | pymupdf | chromium |
| 图片 | 不进沙盒,host 端 `resize_image` | —— | PIL ✓ |

注意:

- **chromium 用 `page.pdf()` 而非截图**:仍是 chromium 渲染(执行 JS、完整 CSS),只是输出 PDF 再栅格化,从而复用统一的分页/选页/DPI 逻辑。
- **chromium 来源**:本机镜像因 guizang PPT 技能已烤入 chromium 于 `/opt/blade/playwright` 并设 `PLAYWRIGHT_BROWSERS_PATH`,故本机无需重建即可跑通。为让 CI/发布镜像也具备,本特性在 `requirements-web.txt` 加 `playwright`,并在 Dockerfile **apt 清理之后** `playwright install --with-deps chromium`(否则 `autoremove` 会清掉其运行库),浏览器装到既有约定路径 `/opt/blade/playwright`(`/root` 会被持久化 user-home 卷挂载遮蔽)。
- **Excel 版面**:`soffice` 转 PDF 易因列宽/分页拆得很碎。后续可在转换前设置"适应页宽 + 横向";当前 MVP 先按 soffice 默认分页。
- 渲染 DPI 取 ~150,再交给 `resize_image` 压到 ≤1280px,平衡清晰度与体积。

## 4. 沙盒转换引擎放置

引擎是一段独立 Python(soffice 调用 + pymupdf 渲染 + playwright 截图 + pygments/pandoc),**不放在 `host/tool_host/` 内**(受禁 IO 约束),而是作为字符串常量/独立模块,运行时由工具经 `ctx.runtime.file_system.write_file` 同步进工作区固定路径(如 `.blade/preview_engine.py`,按内容哈希幂等),再 `command_runner` 调用。

- 选此方案而非"烤进镜像":本项目预发布期迭代快,引擎逻辑随 Python 包版本走、可被单测覆盖、改动不需重建/重发布镜像。chromium 二进制仍需烤进镜像(体积大、不宜每次装)。
- 引擎以参数化 CLI 形态运行:`python .blade/preview_engine.py --in <p> --out <dir> --kind <k> [--pages <r>] [--dpi 150]`,输出 `page-001.png...` 与一行 JSON 元数据(总页数等)到 stdout。

## 5. 单次数量上限

- 默认未指定 `pages` 时取前 `N` 页(建议默认 `N=8`,比现有 PDF 的 6 略宽)。
- 单次硬上限 `MAX_PAGES`(建议 `20`),超出截断并在 `output` 与 `metadata.truncated` 中显式告知(遵循"禁止静默截断")。
- 大文档可由模型多次传 `pages` 分段查看。

## 6. 集成点与文件改动

| 文件 | 改动 |
|---|---|
| `host/src/blade_agent/host/tool_host/preview_ops.py` | **新增** `PreviewToolProvider`(`ToolProvider` 协议):`list_tools()` 返回 `Preview` spec;`call_tool()` 实现路由、调度、打包 |
| `host/src/blade_agent/host/preview_engine_source.py` | **新增** 引擎脚本字符串常量(置于 `host/` 顶层,非 `tool_host/`,避免被禁 IO 规则误伤;同时便于单测直接跑) |
| `host/src/blade_agent/host/tool_host/_artifact_helpers.py` | 复用现有 `resize_image` / `_parse_pdf_page_indices`;如需可抽出 `pack_images_as_data_urls(paths)` 公共函数供 Preview 与 PDF 路径共用 |
| `host/src/blade_agent/host/_engine_runtime.py` | 在 `_register_builtin_providers()` 的 `FileSystem` 分支旁注册 `PreviewToolProvider(file_system, command_runner, tool_result_image_mode=...)` |
| `docker/sandbox-images/default/Dockerfile`(及 `dotnet-sdk` 派生) | 构建期 `playwright install --with-deps chromium`;确认 pandoc/pygments 在位(pygments 需补进 requirements) |
| 模式白名单 | executing 默认带上;planning 为只读白名单——`Preview` 是只读渲染,建议显式加入 planning 白名单 |
| 审批 | 设为免审批(同 `Read`),避免每次预览弹确认;`pause_on_tools` 不含它 |

**行数约束**:`preview_ops.py` 与引擎脚本各自控制在 1500 行内(CI 强制)。引擎逻辑较多时按渲染器拆分。

## 7. 时序(office 文件为例)

```mermaid
sequenceDiagram
    participant M as 模型
    participant P as PreviewToolProvider(host)
    participant FS as file_system
    participant CR as command_runner(沙盒)
    participant E as preview_engine(沙盒)

    M->>P: file:Preview(path="季报.pptx")
    P->>P: resolve_tool_path → host/sandbox 路径; classify=office
    P->>FS: write_file(.blade/preview_engine.py)  (幂等)
    P->>CR: run "python .blade/preview_engine.py --in 季报.pptx --out .blade/pv_xxx --kind office"
    CR->>E: soffice 转 pdf → pymupdf 渲染 page-*.png
    E-->>CR: stdout: {"total_pages":12}
    CR-->>P: ExecuteResult(stdout, code=0)
    P->>P: 经 bind mount 读 host 侧 page-*.png → resize_image → base64
    P->>P: 保留 预览图/季报/page-*.png（仅失败时清理）
    P-->>M: ToolResult(output="季报.pptx 共12页,返回前8页", extra_content=[8×image_url])
```

## 8. 测试策略

- **单元(host)**:对 `preview_engine` 直接在本机跑(开发机有 pymupdf/soffice 时)——给定样例 pdf/docx/pptx/xlsx/md/html/code,断言产出 PNG 数量与元数据页数;`pages` 解析边界(非法范围报错、截断告知)。
- **Provider 单测**:用假的 `command_runner`/`file_system`(参考 `tests/test_host_execution.py` 风格)模拟沙盒返回固定 PNG,断言 `extra_content` 结构、`tool_result_image_mode=="disabled"`/纯文本模型降级、越界路径报错、host 路径脱敏。
- **类型路由**:每种扩展名命中正确 `kind`;`kind` 显式覆盖生效。
- **沙盒集成(可选/手动)**:真实沙盒跑一遍各类型,验证 chromium 已预装、Excel 不散页、中文字体正常。
- 复用现有 `tests/test_sandbox_skill_mount.py` 的沙盒夹具思路。

## 9. 安全考虑

- 路径一律经 `resolve_tool_path` 防逃逸;URL 模式仅允许 `http(s)`,沙盒内 chromium 受沙盒网络策略约束(复用 `build_sandbox_config` 的 network_env)。
- 错误信息经 `scrub_host_path` 脱敏。
- 页面图片保存到工作区可见目录 `预览图/<源名>/`(用户可在文件树查看);引擎脚本等内部产物放隐藏 `.blade/`;渲染前先清同名目录、仅失败时清半成品。
- 自动审批仅因其为只读渲染;不引入任何写用户文件的副作用。

## 10. 未来增强(本期不做)

- Read 联动兜底:当模型对 PPT/扫描 PDF/网页调用 `Read` 却拿到空/低质文字时,在返回里提示改用 `file:Preview`(本期先纯 description 驱动)。
- 预览图磁盘缓存(按文件 hash + revision),避免重复渲染。
- OCR 选项(当前由多模态模型直接"读图",无需 OCR)。
