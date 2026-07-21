# 技术设计

## 架构概览

```mermaid
flowchart TD
    A[Read] --> B{文件类型}
    B -->|小文本| C[直接返回]
    B -->|大文本/结构化数据| D[有限样例 + rg/jq/DuckDB 指引]
    B -->|DOCX/PPTX/XLSX| E[OfficeCLI outline + text]
    E --> F{完整且不超过 8,000 字符}
    F -->|是| C
    F -->|否| G[结构 + 预览 + OfficeCLI 示例]
    B -->|旧 Office 格式| H[LibreOffice 转换指引]
    B -->|PDF| I[Host 文本/图片预算]
```

## 边界

- Host `Read` 保证上下文大小、PDF 页数和图片字节预算。
- OfficeCLI 负责 DOCX/PPTX/XLSX 的语义读取、查询、校验、预览和编辑。
- DuckDB 只负责大量二维数据计算；普通 Excel 阅读不先走 SQL。
- `rg` 负责文本搜索，`jq` 负责 JSON 投影，Poppler/PyMuPDF 负责 PDF。
- Blade CLI 只负责需要 Blade 鉴权、会话、租户或后端 API 的平台能力。
- MiniMax DOCX 不进入默认 `Read` 链路；BladeHub Skill 在复杂模板、业务校验或 OpenXML 修复场景中按需使用其 CLI 或动态 C# 路径。

## 兼容与降级

- `.doc/.ppt/.xls/.xlsb` 先由 LibreOffice 转成现代格式。
- 旧镜像缺少 OfficeCLI 时返回有界 Python 指引，不在 Host 内保留 python-docx/openpyxl/python-pptx 解析分支。
- OfficeCLI 命令固定关闭自动 resident，避免一次性只读操作遗留后台进程。
- 沙盒从 MiniMax 官方固定 commit 构建 self-contained CLI，保留许可证，并预热固定 NuGet 依赖；源码不再复制进 Blade Agent 仓库。
- 最终镜像保留 .NET SDK 和 NuGet 缓存，使 BladeHub Skill 自带的 C# Samples 可在断网环境编译。

## 测试策略

- Python：小 Office 文档直返、大文档指引、OfficeCLI 缺失、旧格式转换、PDF 扫描件预算、大文本通用 CLI 指引。
- Go：确认删除 `blade file` 后其余 Blade CLI 命令正常构建和测试。
- 镜像：检查 OfficeCLI/DuckDB 固定版本、MiniMax 上游 commit 与归档校验和、离线 NuGet 缓存及 Dockerfile 语法。

## 安全考虑

- 所有路径使用 shell quoting。
- 自动执行仅包含固定的 OfficeCLI `outline/text` 命令。
- 所有输出继续经过 64 KiB 文档硬上限。
