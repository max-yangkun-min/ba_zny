# Blade CLI

Blade Agent 的命令行工具，agent-friendly 设计。

## 命令组

| 命令组 | 功能 |
|--------|------|
| `blade memory` | 记忆机制：搜索、列举、读取、写入 |
| `blade session` | 历史会话：列举、搜索、查看文件、按文件名搜索、复制文件 |
| `blade file` | 大文件：识别结构，按关键词、JQ 或只读 SQL 查询 |
| `blade version` | 显示版本 |

## 构建

```bash
cd cli
make build              # 当前平台，输出 dist/blade
make build-all          # 本机架构的 Linux 沙盒二进制，输出 dist/blade
```

依赖：Go 1.22+。无 CGO。

## 使用

在沙盒内运行时，后端自动注入 `BLADE_API_URL` 与 `BLADE_API_TOKEN`，无需任何配置。

本机调试：

```bash
export BLADE_API_URL=http://127.0.0.1:8020
export BLADE_API_TOKEN=***   # 从 Web「个人 API Key」拿
./dist/blade memory search "Python 偏好"
./dist/blade session list --from 2025-05-01
./dist/blade file inspect data/users.json
./dist/blade file query data/users.json --filter '.users[:5]'
```

查询结果超过上下文内联限制时会完整保存到 `data/query_results`；继续对返回的 `result_file` 做一次 JQ/SQL 字段投影即可。

完整命令矩阵与智能体使用指南由 `blade docs gen-skill` 从 cobra 命令定义自动生成（策略内容嵌入在 `internal/cmd/skill_header.md`）。

## 设计原则

- 纯 noun-verb，命令稳定可组合
- 默认输出语义化文本，`--json` + `--jq` 在 CLI 端裁剪，进入 agent context 的只有结果
- 错误信息单行简洁，附修复指引；退出码区分配置错 / 鉴权错 / 服务错 / 网络错
- 日期参数统一用 `YYYY-MM-DD` 格式（如 `--from 2025-05-20`）
