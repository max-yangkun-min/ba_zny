# 解决方案示例 case

两个具体的解决方案示例，覆盖两种类型，供写方案时参照（配合 app-dev 的 `solution-dev` 技能看）。一简一繁：embedded 用平台页面、custom 自建应用。

| Case | 类型 | 场景 | 技能 | 界面 |
|------|------|------|------|------|
| [embedded-resume-screening](embedded-resume-screening.md) | **embedded** | 简历初筛助手（上传一批简历筛选） | `jd_parse` + `resume_match` | `layout_type: solution-app` + `ui.json`（项目列表 + 上传表单），不写前端 |
| [custom-fpv-drone-strike](custom-fpv-drone-strike.md) | **custom** | 单兵/班组 FPV 无人机侦察-打击推演 | `recon_assess` + `strike_plan`（ba_skills） | `agent-native-app` 模板自建地图 + agent-kit SDK，`deploy/` 真部署 |

- **embedded**：平台管界面、技能管业务；纯对话用 `default`，要「项目列表 + 上传表单」用 `solution-app` + `ui.json`。
- **custom**：需要平台页面做不了的定制界面（地图/可视化）时，用 vibe-coding-v2 模板 + SDK 自建 app，打包 `type: custom` 发布上线。

写方案的完整规范见 `blade skill use solution-dev`（及其子文档 `embedded.md` / `custom.md`）。
