# 需求文档

## 简介

`Read` 是文件读取的统一入口。小文件直接返回内容，大文件返回有限样例和适合该格式的通用 CLI 指引。Blade CLI 只保留 Blade 平台能力，不再代理本地文件解析与查询。

## 需求

### 需求 1 - 有界读取

**用户故事：** 作为智能体，我想在一次读取中判断文件内容与后续工具，以便避免把大文件搬入上下文。

#### 验收标准

1. 当文本或结构化文件内容不超过阈值时，`Read` 应该直接返回内容。
2. 当内容超过阈值时，`Read` 应该返回有限样例，并按格式提示 `rg`、`jq`、DuckDB 或有界 Python。
3. 当 PDF 没有文字层时，默认读取不应该返回全部页面图片；显式指定 `pages` 时仍应遵守页数和总字节预算。

### 需求 2 - OfficeCLI 统一读取 Office 文档

**用户故事：** 作为智能体，我想用同一套语义工具读取 Word、PowerPoint 和 Excel，以便理解结构、公式、样式、批注和隐藏项。

#### 验收标准

1. 当默认读取 `.docx/.pptx/.xlsx/.xlsm` 时，系统应该调用 OfficeCLI 的 `outline` 和有界 `text`。
2. 当 OfficeCLI 确认内容完整且不超过 8,000 字符时，`Read` 应该一次返回结构和完整内容。
3. 当输出截断或超过阈值时，`Read` 应该返回结构、有限预览和可复制的 OfficeCLI 查询示例。
4. 当读取 `.doc/.ppt/.xls/.xlsb` 时，系统应该提示先用 LibreOffice 转换，再使用 OfficeCLI。
5. 当旧沙盒缺少 OfficeCLI 时，系统应该提示智能体编写有界 Python；不得保留另一套服务端 Office 解析协议。
6. 当 Excel 任务需要大量聚合、SQL 过滤或跨数据源关联时，系统应该提示直接使用 DuckDB CLI。

### 需求 3 - 薄 Blade CLI

**用户故事：** 作为维护者，我想让 Blade CLI 聚焦平台能力，以便避免维护通用文件工具的低质量副本。

#### 验收标准

1. Blade CLI 不应该提供 `blade file inspect/query/preview`。
2. 沙盒应该直接提供 OfficeCLI、DuckDB、jq、rg、Poppler、LibreOffice 等通用工具。
3. 沙盒不应该从 Blade Agent 仓库内嵌 `minimax-docx` 源码，而应该从 MiniMax 官方固定 commit 构建 CLI 并预热 NuGet 依赖。
4. 当 BladeHub 的 MiniMax DOCX Skill 需要修改 C# Samples 时，沙盒应该支持在断网环境中编译执行。
