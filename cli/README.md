# Blade CLI

Blade Agent 的命令行工具，agent-friendly 设计。v1 试点：记忆机制。

## 构建

```bash
cd cli
make build              # 当前平台
make build-linux-amd64  # 沙盒镜像用
make build-linux-arm64
```

依赖：Go 1.22+。无 CGO。

## 使用

在沙盒内运行时，后端自动注入 `BLADE_API_URL` 与 `BLADE_API_TOKEN`，无需任何配置。

本机调试：

```bash
export BLADE_API_URL=http://127.0.0.1:8020
export BLADE_API_TOKEN=sk-blade-xxxxxxxx   # 从 Web「个人 API Key」拿
./dist/blade memory search "Python 偏好"
```

完整命令矩阵见 `agent_env/skills/blade-cli/SKILL.md`。

## 设计原则

参考 `~/Downloads/cli-design-gh.md`：

- 纯 noun-verb，命令稳定可组合
- 默认输出语义化文本，`--json` + `--jq` 在 CLI 端裁剪，进入 agent context 的只有结果
- 错误信息单行简洁，附修复指引；退出码区分配置错 / 鉴权错 / 服务错 / 网络错
