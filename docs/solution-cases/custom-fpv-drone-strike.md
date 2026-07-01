# 示例方案（Custom）：单兵/班组 FPV 无人机侦察-打击推演

一个**自定义（custom）类型**解决方案示例：战术级、小场景——一小片战场、一架 FPV 无人机、一次交战。用 `agent-native-app` 模板自建**地图前端**，前端用 `@blade-hq/agent-kit` SDK 连智能体，两个 `ba_skills` 承载「侦察态势评估」和「打击航线规划」。

- **类型**：`custom`（自带前端/服务，平台不代渲染，打开=跳到部署好的服务）
- **模板**：`agent-native-app`（自带 leaflet 地图 + agent-kit SDK + `ba_skills/`）
- **内嵌技能**：2 个 `ba_skills` —— `recon_assess`（侦察态势评估）+ `strike_plan`（打击航线规划）
- **对标**：和 [embedded-battlefield-brief.md](embedded-battlefield-brief.md) 的纯文字方案形成「一简一繁」；和模板自带的 strike-simulation 同族，但**小一号、战术级**。

## 1. 场景与目标

单兵/班组用一架 FPV 无人机执行一次侦察-打击任务，想要一个**地图化的推演助手**：
1. 无人机回传（画面描述/坐标）→ 助手**识别并定位目标、评估威胁、标出掩体与地形**，在地图上呈现态势；
2. 在态势上**规划打击航线**（接敌+规避路线、投弹点、打击时机），地图上画出航线与打击点；
3. 全程智能体逐步推演、指挥员在地图上确认/调整。

## 2. 为什么是 custom（而不是 embedded）

- 核心是**地图上的态势与航线可视化**（目标点、威胁圈、掩体、无人机航线、打击点），平台标准页面 / `solution-app` 的「列表+表单」都做不了 → 必须自带前端。
- 前端要主动画图、接收智能体逐步产出的态势/航线并渲染 → 用 `agent-native-app` 模板（地图 + SDK）最贴。
- 「用到 blade-agent 能力」= 侦察评估、航线规划这类判断交给智能体（两个 `ba_skills`），前端只负责地图展示与人工确认。

## 3. 整体架构

```
[地图前端(自建, leaflet)]  --agent-kit SDK-->  [blade-agent 后端]
        ↑ 渲染态势/航线                              ↓ 加载 ba_skills、逐步推演
   读会话目录里的产物(GeoJSON/说明)  <---  智能体把 recon/strike 结果写进会话目录
```
- 前端建 BA 会话、把 `ba_skills` 上传到会话、用 `<ChatView>` 承载对话；
- 智能体按 `recon_assess` / `strike_plan` 推演，把结构化结果（目标、威胁圈、航线，用 GeoJSON）+ 说明写进会话目录；
- 前端轮询会话目录、把 GeoJSON 渲染到地图，指挥员在图上确认。

## 4. 目录结构（custom 方案包）

```
fpv-recon-strike/
├── README.md
├── logo.svg
├── solution.yaml              # type: custom
├── deploy/
│   ├── meta.yaml              # install_required: true + service_url + health_check
│   └── docker-compose.yaml
└── source_codes/              # agent-native-app 应用本体
    ├── frontend/              # 地图 UI + agent-kit SDK（拷 vibe-coding-v2/agent-native-app 的 frontend 改）
    ├── backend/               # FastAPI：托管前端 dist + 少量业务/静态
    └── ba_skills/             # 随 app 分发、运行时由前端上传到会话的 blade-agent 技能
        ├── recon_assess/
        │   └── SKILL.md
        └── strike_plan/
            └── SKILL.md
```

> **两个「技能」在哪**：custom 方案的技能是 `source_codes/ba_skills/` 下的 `ba_skills`，**不是**解决方案顶层的 `skills/`（那是 embedded 的 local_skills）。它们随 app 分发，会话启动时由前端 SDK `uploadSessionSkill` 传到 BA 会话，智能体即可 `blade skill use`。
>
> **要不要 `roles/`**：custom 方案作为独立服务运行，打开=跳 `service_url`，不经 blade-agent 的「角色/会话-模板」机制，所以**不需要 `roles/`**。（若解决方案库校验要求至少一个角色，加一个 nominal 的 `roles/default/role.yaml`，custom 下不实际使用。）

## 5. `solution.yaml`

```yaml
id: fpv-recon-strike
name: FPV 无人机侦察-打击推演
manifest_version: 3
version: "0.1.0"
description: 战术级单兵/班组 FPV 无人机侦察-打击推演，地图上呈现态势、威胁与航线
type: custom
layout_type: default
logo: logo.svg
```

## 6. 两个 `ba_skills`

### `source_codes/ba_skills/recon_assess/SKILL.md`

```markdown
---
name: 侦察态势评估
description: 由 FPV 无人机回传识别并定位目标、评估威胁、标出掩体与地形，产出可上图的态势
---

# 侦察态势评估

输入是无人机回传的画面描述 / 坐标 / 观察，输出**结构化战术态势**，供前端上图。只做态势，不规划打击（交给 strike_plan）。

## 产出（写入会话目录 `recon/situation.geojson` + `recon/brief.md`）

- **目标（targets）**：类型（人员/车辆/工事…）、坐标、置信度、威胁等级（高/中/低）。
- **威胁区（threats）**：敌火力/观察可覆盖的范围（圆或多边形），标明依据。
- **掩体与地形（cover）**：可利用的掩蔽物、遮蔽路线、开阔/暴露区。

GeoJSON 里每个要素带 `properties.kind`（`target`/`threat`/`cover`）、`properties.label`、`properties.level`，便于前端按类型着色。

## 规则
- **只报观察到的**：看不清/不确定的标 `confidence: low`，不要脑补成确定目标。
- **威胁分级要有依据**：写清为什么高/中/低（武器、距离、是否已发现我）。
- 每识别一个目标或更新态势，都要**更新会话目录里的 geojson 并简述变化**，让指挥员在图上实时看到。
```

### `source_codes/ba_skills/strike_plan/SKILL.md`

```markdown
---
name: 打击航线规划
description: 在侦察态势基础上规划 FPV 无人机接敌/规避航线、投弹点与打击时机
---

# 打击航线规划

基于 recon_assess 产出的态势（`recon/situation.geojson`）规划一次打击。没有态势就先要求先做侦察评估。

## 产出（写入会话目录 `strike/plan.geojson` + `strike/plan.md`）

- **航线（route）**：从当前位置到打击点的 LineString，尽量沿掩蔽/规避威胁区，标关键转向点。
- **打击点（strike_point）**：投弹/命中点坐标 + 打击目标 + 建议打击时机（如「敌车辆停车间隙」）。
- **规避（avoid）**：航线为规避哪些威胁区而绕行，注明。
- **毁伤预测**：预计效果与不确定性（受角度/风/目标机动影响）。

`plan.geojson` 要素 `properties.kind` 用 `route`/`strike_point`/`avoid`，前端叠加在态势图上渲染。

## 规则
- **航线避开威胁区**：优先沿 recon 标出的 `cover`，穿越 `threat` 要说明代价与必要性。
- **给备选**：至少给主航线 + 1 条备选（不同接敌方向），说明各自利弊。
- **等指挥确认再定案**：产出方案后停下等指挥员在图上确认/调整，不要自动「执行」。
```

## 7. 前端：用 `@blade-hq/agent-kit` 连智能体 + 渲染到地图

拷 `coding_templates/vibe-coding-v2/agent-native-app` 的 `frontend/` 改（**先读模板里的 `开发规范.md`**：后端 5001、前端 5000、不改 `main.tsx`、接口走相对路径）。关键接入（细节 `blade skill use agent_native_app_guide`）：

**初始化 + 建会话 + 上传 ba_skills**
```ts
import { BladeClientProvider, bootstrapBladeClient } from "@blade-hq/agent-kit/react"
import { ChatView } from "@blade-hq/agent-kit/chat"

const client = bootstrapBladeClient({
  baseUrl: import.meta.env.VITE_BA_BASE_URL || window.location.origin,
  token: () => getEffectiveToken() || undefined,   // 部署到平台后留空，后端 cookie 自动注入
})

// 建会话
const { session_id } = await client.sessions.createSessionWithRequest({
  intent: "FPV 无人机侦察-打击推演",
})

// 幂等上传两个 ba_skills（打包脚本从 ba_skills/ 生成 files）
for (const s of [RECON_SKILL, STRIKE_SKILL]) {
  const existing = await client.skills.listSessionSkills(session_id)
  if (!existing.some(x => x.skill_id === s.name))
    await client.skills.uploadSessionSkill(session_id, { name: s.name, files: s.files })
}
```

**对话 UI**
```tsx
<BladeClientProvider client={client}>
  <div className="grid grid-cols-[1fr_380px]">
    <MapView sessionId={session_id} />         {/* 左：地图，渲染态势/航线 */}
    <ChatView sessionId={session_id} />        {/* 右：与智能体对话推演 */}
  </div>
</BladeClientProvider>
```

**把智能体产出渲染到地图**（轮询会话目录里的 GeoJSON）
```ts
// 智能体把 recon/situation.geojson、strike/plan.geojson 写进会话目录
const entries = await client.sessions.listDir(session_id, "recon")
const url = client.buildAuthedUrl(
  `/api/sessions/${session_id}/files/${encodeURIComponent("recon/situation.geojson")}`)
const situation = await (await fetch(url)).json()
// 按 properties.kind（target/threat/cover）着色，叠加到 leaflet；strike/plan.geojson 同理叠航线与打击点
```

## 8. 部署文件

### `deploy/meta.yaml`
```yaml
install_required: true
compose_file: docker-compose.yaml
service_url: http://localhost:8090
health_check:
  type: http
  target: http://localhost:8090/healthz
  expected_status: 200
  interval_seconds: 10
```

### `deploy/docker-compose.yaml`
```yaml
services:
  app:
    image: ${REGISTRY:-registry.local}/fpv-recon-strike:latest   # 由 CI 从 source_codes 构建
    ports:
      - "8090:8090"
    environment:
      - VITE_BA_BASE_URL=${BA_BASE_URL}     # 指向平台 blade-agent，供前端 SDK 连
```
> 镜像可由 `.gitea/workflows/` CI 从 `source_codes/` 构建并推送（runner/镜像仓库属平台基建）。本地开发按模板的前后端端口跑；部署细节 `blade skill use deploy_guide`。

## 9. 发布与上线

```bash
blade solution publish --org <组织> solutions/fpv-recon-strike
```
- 在 Hub 里点「上线」：custom 是**真部署**——blade-os 按 `docker-compose.yaml` 起容器、按 `health_check` 探活，全过转「运行中」。
- 用户「打开」= 跳到 `service_url`（部署好的地图应用，所有用户共享）。

## 10. 小结（这个 case 体现了什么）

| 点 | 体现在哪 |
|---|---|
| 为什么 custom | 地图态势/航线可视化，平台页面做不了 |
| 用哪个模板 | `agent-native-app`（地图 + SDK + ba_skills） |
| 怎么用 SDK | `bootstrapBladeClient` + `createSessionWithRequest` + `uploadSessionSkill` + `ChatView` + `listDir`/`buildAuthedUrl` 读产物 |
| 2 个技能 | `recon_assess` / `strike_plan`（ba_skills，写 GeoJSON 供上图） |
| 怎么发布 | `type: custom` + `deploy/`（真部署）→ `service_url` 外链打开 |
