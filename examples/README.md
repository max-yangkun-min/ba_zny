# Blade Agent 第三方集成示例

本目录面向**接收 SDK 包与示例的第三方开发者**，演示在自己的业务系统中对接 Blade Agent 智能体能力。

前端对接有三种形态，按需选择：

| 形态 | 适用场景 | 示例 |
|------|----------|------|
| `@blade-hq/agent-react` | React 项目，要开箱即用的聊天界面或自建 UI | [`react-sdk-example/`](react-sdk-example/) |
| `@blade-hq/agent-client` | Vue / Svelte / Node.js / 自建 UI（框架无关） | 见包内 README 与 public-skills 文档站 |
| `blade-agent.js` + `<blade-chat>` | 纯静态 HTML，不引 npm | [`embed/`](embed/) |

后端（Python）对接见 [`python/`](python/)。

## SDK 打包（Blade 侧维护）

第三方拿到的 `.tgz` 在本仓库内生成，保证与服务端版本配套：

```bash
# 仓库根目录
pnpm --dir web run examples:pack
```

产物输出到 `examples/react-sdk-example/vendor/`：

```text
blade-hq-agent-client-2.0.0.tgz
blade-hq-agent-react-2.0.0.tgz
```

脚本 [`scripts/examples-pack.mjs`](../scripts/examples-pack.mjs) 会构建两个包、生成发布形态的 package.json（改写 `workspace:*` 依赖）后打包。

静态产物 `blade-agent.js` 由 `agent-react` 的 `build:embed` 生成，随 Blade 前端部署在 `/sdk/blade-agent.js`，第三方无需单独交付文件。

一键验证示例可运行：

```bash
pnpm --dir web run examples:dev
# 浏览器打开 http://localhost:5930
```

## 交付物清单

| 类型 | 文件 / 目录 | 说明 |
|------|-------------|------|
| 前端 SDK | `blade-hq-agent-client-<版本>.tgz`、`blade-hq-agent-react-<版本>.tgz` | npm 对接包（React 项目两个都要装） |
| 后端 SDK | 仓库根 `dist/*.whl`（在 `agent-kit-python/` 下 `uv build` 生成） | Python async SDK |
| 示例 | 本 `examples/` 目录 | `react-sdk-example/`、`embed/`、`python/` |

SDK 完整 API 文档随包附带（各包 `README.md` 与 `public-api.md`），仓库内位置：

- `web/packages/agent-client/README.md`
- `web/packages/agent-react/README.md`

> 版本配套：`@blade-hq/agent-client` 2.x 需要 Server 1.1.1 及以上；不匹配时 SDK 会抛出带明确提示的 `VersionMismatchError`（见 agent-client README「版本握手」）。旧包 `@blade-hq/agent-kit` 已废弃。
