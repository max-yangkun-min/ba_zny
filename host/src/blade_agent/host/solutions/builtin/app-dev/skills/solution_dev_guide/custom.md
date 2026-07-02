# 自定义方案：自己写代码 + blade-agent 能力（solution_dev_guide 子文档）

> 本文是 `solution_dev_guide` 技能的 **custom 专项子文档**。讲 custom 类型——平台现成页面满足不了、要自定义界面/可视化/独立服务，且用到 blade-agent 智能体能力时怎么做；通用部分见主 `SKILL.md`。

> 什么时候用 custom：需要独特交互（地图/3D/自定义可视化）、或一个自带前后端的独立应用。**大多数方案不需要 custom**，能用 embedded（`layout_type: default` 或 `solution-app`）就别自建前端。

## 1. 全流程三步

1. **建 app**：用 vibe-coding-v2 模板搭骨架（§2）。
2. **接 blade-agent 能力**：用 `@blade-hq/agent-kit` SDK 连 BA、建会话、发消息、读产物（§3）。
3. **打包成 custom solution 发布**：`source_codes/` + `deploy/` + `type: custom`（§4）。

## 2. 用哪个模板（vibe-coding-v2）

先 `blade skill use template_guide` 看怎么选模板、怎么拷进项目、怎么读项目内 `开发规范.md`。两个模板：

| 模板 | 定位 | 用 blade-agent 能力？ |
|------|------|:--:|
| `react-fastapi` | 普通 React + FastAPI 全栈业务应用（分层后端 + Radix UI 前端） | 否 |
| **`agent-native-app`** | **接入 blade-agent 智能体的原生应用**：前端用 SDK 连 BA、自带 `ba_skills/`、典型「人机协作工作台」 | **是** |

**要用到 blade-agent 能力，就用 `agent-native-app`。** 模板的具体位置和拷贝命令**以 `template_guide` 为准**（不同会话里模板暂存路径可能不同，别硬编码 `.agent/solution/_templates/…` 之类路径——那在 app-dev 会话里不一定存在，直接 `cp` 会报 `cannot stat`）。拷好后**必须先读项目内 `开发规范.md`** 再改（约定：后端 5001、前端 5000、不改 `main.tsx`、接口走相对路径经 Vite proxy）。

## 3. 用 SDK 接 blade-agent（`@blade-hq/agent-kit`）

细节看 `blade skill use agent_native_app_guide`（四模块边界、两种布局、页面↔智能体 `__bladeBridge` 通信协议、产物承载）。这里给最小骨架：

**初始化 client（前端入口）**
```ts
import { BladeClientProvider, bootstrapBladeClient } from "@blade-hq/agent-kit/react"
const client = bootstrapBladeClient({
  baseUrl: import.meta.env.VITE_BA_BASE_URL || window.location.origin,
  token: () => getEffectiveToken() || undefined,  // 部署到平台后留空，后端 cookie 自动注入
})
// 外层包 <BladeClientProvider client={client}> … </BladeClientProvider>
```

**建会话**
```ts
const res = await client.sessions.createSessionWithRequest({ intent: "一句话说明用户要做什么" })
// res.session_id —— 写回 URL（如 /s/<id>）便于刷新恢复
```

**把方案自带技能上传到会话**（幂等；技能放模板的 `ba_skills/<skill>/`）
```ts
// name 必须是「命名空间/技能名」两段式，匹配 ^[a-z0-9-]+/[a-z0-9-]+$，
// 例如 "strike/simulation"；直接用 ba_skills 下的单段目录名（如 "simulation"）会被上传接口拒绝。
const SKILL_NAME = "strike/simulation"
const skills = await client.skills.listSessionSkills(sessionId)
if (!skills.some(s => s.skill_id === SKILL_NAME))
  await client.skills.uploadSessionSkill(sessionId, { name: SKILL_NAME, files: SKILL_FILES })
```

**聊天 UI**（整块聊天直接用组件）
```ts
import { ChatView } from "@blade-hq/agent-kit/chat"
<ChatView sessionId={sessionId} />
```

**读智能体产物**（轮询会话目录里的文件渲染到界面）
```ts
const entries = await client.sessions.listDir(sessionId, "step1")
const url = client.buildAuthedUrl(`/api/sessions/${sessionId}/files/${encodeURIComponent(path)}`)
```

`ba_skills/<skill>/{SKILL.md, server.py?}`：随 app 分发、会话启动时由前端上传给智能体的 blade-agent 技能；`server.py` 是可选的 MCP stdio server（通过 `mcp2cli` 调工具），产物写到会话目录再由前端读出展示。

## 4. 打包成 custom solution

app 做好后，按解决方案目录组织（见主 `SKILL.md` §2），关键差异在 `type` 和 `deploy/`：

```
<solution>/
├── solution.yaml          # type: custom
├── README.md
├── source_codes/          # 你的 app 代码（前端 + 后端）
└── deploy/
    ├── meta.yaml          # install_required: true + service_url + health_check
    └── docker-compose.yaml
```

**`solution.yaml`**（custom 关键是 `type: custom`）：
```yaml
id: strike-sim
name: 打击态势推演
manifest_version: 3
version: "0.1.0"
type: custom
layout_type: default
roles:
  - default
```
（custom 方案仍需 `roles/<id>/role.yaml`，`id`/`name`/`version` 必填——见主 `SKILL.md` §4。）

**`deploy/meta.yaml`**（决定「上线」怎么起服务、怎么探活）：
```yaml
install_required: true              # custom 必须 true，才会真部署起容器
compose_file: docker-compose.yaml
service_url: http://localhost:8080  # 部署后对外访问入口（可用 ${VAR}）
health_check:
  type: http
  target: http://localhost:8080/healthz
  expected_status: 200
```

**`deploy/docker-compose.yaml`** —— 两种写法二选一：

- **A. `build:` 从源码构建（推荐，自带源码就用它）**：上线时平台按 `source_codes/` 现场构建镜像。`context` 按 docker 惯例**相对本 compose 文件所在目录（`deploy/`）**写。
  ```yaml
  services:
    app:
      build:
        context: ../source_codes/frontend   # 相对 deploy/；构建目录须在方案目录内
        dockerfile: Dockerfile
      ports:
        - "8080:8080"
      environment:
        - VITE_BA_BASE_URL=${BA_BASE_URL}
  ```
- **B. 预构建 `image:`（镜像已由 CI 构建推送）**：
  ```yaml
  services:
    app:
      image: ${REGISTRY:-registry.local}/<id>:latest
      ports: ["8080:8080"]
  ```

> 约束：service 要么有 `build:` 要么有 `image:`；`build.context` 不能逃出方案目录（越界会被拒）。用 A 时把 `Dockerfile` 放进 `source_codes/<对应目录>/`。部署细节看 `blade skill use deploy_guide`。

## 5. 发布与上线

1. `blade solution publish --org <组织> solutions/<id>`（同主 `SKILL.md` §9）。
   - **发布前会自动跑「预编译测试」**：对 compose 里每个带 `build:` 的 service，按它声明的 `context` + `Dockerfile` 跑一次 `docker build`——**与上线时 blade-os 的构建完全一致的方式**（同一 context、同一 Dockerfile），从而在发布阶段就把 Dockerfile 里会失败的编译（依赖冲突、tsc 报错、`COPY` 缺文件等）暴露出来。**构建不过会直接中止发布并贴出 docker build 日志**——先修好再发。急用可 `--skip-build-check` 跳过（不推荐）。
   - 因为它就是跑你的 Dockerfile，所以**预编译能过 ≈ 上线能构建**：不会出现「本地 npm build 过了、进 Dockerfile 却挂」的偏差。本机没有 docker 时会自动跳过（上线时仍按 Dockerfile 构建）。
2. 在 Hub 里点「上线」：custom 方案是**真部署**——blade-os 按 `docker-compose.yaml` 起容器（有 `build:` 就现场构建镜像）、按 `health_check` 探活，全过才转「运行中」。
3. 用户「打开」= 跳转到 `service_url`（已部署的服务，所有用户共享，探活通过才可点）。

> **现状说明**：schema 里 `ui.json` 的 `mount`(iframe/spa/webcomponent)/`entry` 把自定义前端挂进平台对话页的能力**尚在接入中**。当前 custom 的可用形态是上面这套——**自带独立服务 + `deploy/` 真部署 + 用 `service_url` 外链打开**。要「自定义前端 + 用平台会话」的话，就按 agent-native-app 那样：app 自己用 SDK 连 BA，部署后靠 cookie 注入鉴权。
