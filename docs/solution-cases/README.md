# 解决方案示例 case

两个具体的解决方案示例，覆盖两种类型，供写方案时参照（配合 app-dev 的 `solution-dev` 技能看）。两个 case 主题统一（军事）、繁简对照。

| Case | 类型 | 场景 | 技能 | 界面 |
|------|------|------|------|------|
| [embedded-battlefield-brief](embedded-battlefield-brief.md) | **embedded** | 战场态势研判助手 | `situation_brief` + `threat_assess` | `layout_type: default`，纯对话，无图无 ui.json（最省事） |
| [custom-fpv-drone-strike](custom-fpv-drone-strike.md) | **custom** | 单兵/班组 FPV 无人机侦察-打击推演 | `recon_assess` + `strike_plan`（ba_skills） | `agent-native-app` 模板自建地图 + agent-kit SDK，`deploy/` 真部署 |

- **embedded**：平台管界面、技能管业务；适合纯文字/结构化业务流。
- **custom**：需要平台页面做不了的定制界面（地图/可视化）时，用 vibe-coding-v2 模板 + SDK 自建 app，打包 `type: custom` 发布上线。

写方案的完整规范见 `blade skill use solution-dev`（及其子文档 `embedded.md` / `custom.md`）。
