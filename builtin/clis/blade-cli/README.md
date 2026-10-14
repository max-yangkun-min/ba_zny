# Blade CLI

Blade Agent 的命令行工具，agent-friendly 设计。

## 命令组

| 命令组 | 功能 |
|--------|------|
| `blade chat` | 创建会话、发送普通消息、等待或停止运行 |
| `blade session` | 会话文件：上传、查看 tree、下载文件或目录 |
| `blade version` | 显示版本 |

记忆、历史查询、看板、协同消息与文件列表、端口、项目创建、后台任务查询/停止及 UI 展示已迁移到 Go lazy 工具。智能体通过 `lazy_tool_inspect` 查看参数、`lazy_tool_run` 调用；对应旧 CLI 命令已删除。session、room、topic 的文件传输仍使用 CLI。

## 构建

```bash
cd builtin/clis/blade-cli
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
./dist/blade version
```

智能体通过 `blade --help` 发现命令组，再使用 `blade <命令组> --help` 查看所需说明。

### 脚本化会话测试

```bash
# 默认阻塞，结束后输出 session_id、状态和本轮 AI 消息
./dist/blade chat run "开发一个图书管理软件"

# 确认本轮启动后立即退出，再由独立命令等待
SESSION_ID="$(./dist/blade chat run "生成一份报告" -d --jq '.session_id')"
./dist/blade chat wait "$SESSION_ID"

# Ask User Question 的回答仍是普通文字消息
./dist/blade chat send "$SESSION_ID" "选择蓝色，并继续"

# 上传开发中的本地资源
./dist/blade chat run "读取输入并生成摘要" \
  --solution ./solution --biz-role reviewer \
  --skill ./skill \
  --file ./fixtures/source.txt=input/source.txt

# 查找并下载 workspace 成果
./dist/blade session tree "$SESSION_ID" -L 4
./dist/blade session copy-file "$SESSION_ID" output/report.pptx
./dist/blade session copy-dir "$SESSION_ID" output
```

## 设计原则

- 纯 noun-verb，命令稳定可组合
- 默认输出语义化文本，`--json` + `--jq` 在 CLI 端裁剪，进入 agent context 的只有结果
- 错误信息单行简洁，附修复指引；退出码区分配置错 / 鉴权错 / 服务错 / 网络错
- Blade CLI 只承载 Blade 平台能力；本地文件使用 OfficeCLI、DuckDB、jq、rg 等通用 CLI 处理
