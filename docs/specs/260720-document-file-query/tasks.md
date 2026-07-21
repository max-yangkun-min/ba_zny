# 实施计划

- [x] 1. 统一 Office 文档读取
  - DOCX/PPTX/XLSX 使用 OfficeCLI outline + text
  - 小文档直返，大文档返回专业查询指引
  - _需求：需求 1、需求 2_

- [x] 2. 保留 PDF 平台边界
  - 保留文本与扫描页读取预算
  - 大 PDF 提示 Poppler、rg 和 Read pages
  - _需求：需求 1_

- [x] 3. 删除通用 Blade 文件封装
  - 删除 `blade file inspect/query/preview` 及 artifact 包
  - 大文本直接提示 rg、jq、DuckDB
  - _需求：需求 1、需求 3_

- [x] 4. 精简沙盒 Office 工具
  - 删除 Blade Agent 仓库内嵌的 `minimax-docx` 源码
  - 从 MiniMax 官方固定 commit 构建 CLI，保留许可证并预热离线 NuGet 依赖
  - 保留 OfficeCLI、DuckDB、LibreOffice 和支持 BladeHub Skill 动态 C# 的 .NET SDK
  - _需求：需求 2、需求 3_

- [x] 5. 完成回归验证
  - Python 聚焦与全量测试
  - Go 测试和构建
  - Dockerfile 静态检查
  - _需求：全部需求_
