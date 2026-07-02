# 解决方案测试用例

两个**测试用例**，覆盖 embedded / custom 两种类型。每份只讲**需求 + 验收标准 + 怎么测**，**不规定如何实现**——实现由智能体在应用开发（app-dev）会话里用 `solution_dev_guide` 技能产出，再拿验收标准来验它做得对不对。

| 用例 | 类型 | 考点 | 场景 |
|------|------|------|------|
| [内嵌-简历初筛助手](内嵌-简历初筛助手.md) | **embedded** | `solution-app` + `ui.json` 上传表单 + 多技能 | 上传 JD + 一批简历，自动匹配打分排序 |
| [自定义-FPV无人机侦察打击](自定义-FPV无人机侦察打击.md) | **custom** | 自建地图前端 + agent-kit SDK + ba_skills + 真部署 | 战术级 FPV 无人机侦察-打击，地图呈现态势与航线 |

一简一繁：embedded 用平台页面（不写前端），custom 自建应用（地图可视化）。两份都能作为「让智能体用 solution_dev_guide 造方案」的验收基准。

写方案的完整实现规范见 `blade skill use solution_dev_guide`（及子文档 `embedded.md` / `custom.md`）。
