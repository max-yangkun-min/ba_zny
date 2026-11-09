# Personal Agent

PA 是单管家应用。main 负责理解意图、决策、委派和验收，worker 负责执行。目标、任务、等待、记忆与订阅保存于账本。

```mermaid
flowchart TD
  U[用户消息] --> I[统一入口]
  E[事件、到期等待、执行回执] --> I
  I --> M[个人管家]
  M --> W[Workers]
  W --> I
  M <--> L[状态账本]
  L --> UI[目标页与成果]
```

管家可直接只读文件、查询完整工作记录；修改文件、代码、浏览器、连接器和 Mod 开发交 worker。委派携带 goalId，结果与成果按原目标归属。目标页追加要求仍交给同一管家。

每轮 Context 自动提供目标摘要、在途工作、记忆、输入时间和用户提交时的界面资料（目标、Mod 与引用消息；没有的项写“无”）。BA 负责差异、去重、流式/历史与压缩后恢复。时间安排、外部反馈和 worker 回执都进入 main；仅没有具体等待的目标才定期兜底检查。免打扰期间目标到期检查延后，在途工作没有新结果时跳过，用户消息优先。

连接飞书后，助手会在主会话询问偏好，确认后保存到设置 → 规则 → 飞书。此前已经连接的账号不会自动收到引导；可在飞书详情页或规则页点“重新设置”。重新设置会修改同来源的规则；“先回表情”改为否会恢复“问我”，跳过则保留原设置。中途关闭页面或改聊其他事情不会删除已保存的规则。

## 五个能力模块

| 能力 | 输入 | 输出与评测 |
| --- | --- | --- |
| [统一记忆](server/memory.ts) | 当前用户背景与绑定的用户原话 | 修订后的背景、来源和本轮 Context；核对纠正、保留与来源准确性 |
| [实时入口](server/event-subscriptions.ts) | SuperWork/Webhook 事件、订阅条件与工作引用 | 过滤依据、接收者和可靠命令；核对召回、关联、无效唤醒、延迟与成本 |
| [自由操作](server/schedules.ts) | 工作要求、继续时间或周期 | 原工作续接与执行结果；核对达成、到期、重启恢复和成本 |
| [巡检反思](server/watchdog.ts) | 原请求、执行、安排和交付证据 | 技术恢复记录、方法调整；核对恢复、重复动作与正常等待 |
| [Mod 展示](solution/skills/mod-development/SKILL.md) | 自然语言需求、当前界面和业务数据 | 可操作并持久保存数据的界面；固定 Flash 衡量首次成功、意图达成、耗时与修复 |

模块沿用当前存储与执行链路。当前范围提供明确接口、固定案例和效果基线。

## 开始使用

1. 登录 Blade 账号，直接交代工作；消息、文件和成果回到同一时间线。
2. 需要持续推进时说明目标、期望结果与约束。目标页查看进展、下一步和等待事项；从目标详情追加要求会送给管家并附带目标背景。
3. 日常工作直接交给管家。需要调整时继续说明；在活动中查看执行、成果与问题，明确停止时终止对应工作。
4. 说明“稍后继续”或具体频率，助手会保存安排；定时任务页可暂停、恢复、续开或删除。
5. 描述想要的界面，让助手创建或修改 Mod。右上角“切换 Mod”可选择已有界面或返回默认助手；刷新后业务数据保留。

原生问题支持选择和自行填写；回答始终回到原问题来源。输入支持附件、粘贴图片和引用回复。连接外部账号时按授权卡片操作，已有工作沿原来源继续。

## 本地运行

PA 拥有独立 React UI、Node 服务、SQLite 和镜像，后端通过本仓库公开 SDK 使用 BA。Node 与 pnpm 要求见 [package.json](package.json) 和 [workspace](../../web/package.json)。

```sh
cd web
pnpm --filter @agent/personal-agent... install --frozen-lockfile
pnpm --filter @agent/personal-agent dev
```

打开 http://localhost:5173，登录后浏览器转交一次授权码，PA 后端换取凭据并加密保存。PA 主动连接 BA 的应用工具通道。配置从 [预览配置](deploy/config.preview.json) 起步，字段与默认值见 [config.ts](server/config.ts)；BA 地址须为浏览器和后端都可访问的根地址。

数据按 BA 地址隔离，切回原 BA 可继续使用原数据。备份整个数据目录，保留 SQLite、附件和加密 key；单实例运行。切换与恢复见 [本轮交付记录](../../docs/specs/261102-pa-modular-redesign/validation.md)。

## 验证与发布

```sh
# web/ 目录
pnpm --filter @agent/personal-agent typecheck
pnpm --filter @agent/personal-agent test
pnpm --filter @agent/personal-agent... build
pnpm --filter @agent/personal-agent package:production /tmp/personal-agent-production
```

固定场景与证据检查见 [benchmarks](benchmarks/README.md)。真实路径脚本 [pa-redesign-real-path.mjs](tests/pa-redesign-real-path.mjs) 使用测试账号、公开 PA HTTP 接口和真实 runner，记录原请求、执行及持久结果。Mod benchmark 固定 DeepSeek V4.1 flash，逐项检查真实浏览器操作、数据和刷新恢复；手工样板与模型生成结果分别记录。

PA 独立 beta 序列、双架构镜像与发布流程见 [release Skill](../../.claude/skills/release/SKILL.md) 和 [workflow](../../.github/workflows/personal-agent-image-release.yml)。镜像包含同一提交构建的 SDK。部署使用 [Compose](deploy/compose.yaml) 及独立配置、数据挂载；升级前可在隔离数据副本执行 [verify-data-upgrade.mjs](scripts/verify-data-upgrade.mjs)。

[桌面客户端](desktop/README.md) · [Android](android/README.md) · [设计意图与不变量](AGENTS.md) · [本轮设计](../../docs/specs/261102-pa-modular-redesign/design.md) · [交付验收与效果](../../docs/specs/261102-pa-modular-redesign/validation.md)

Windows 客户端在后台或收起到托盘时，收到新的助手消息会闪烁任务栏图标，托盘图标每半秒交替显示与隐藏，不显示红点；打开主窗口后停止闪烁并恢复原图标。首次加载的历史、自己发送的消息和普通执行状态不触发提醒，不弹系统通知或抢占焦点。

### 子账号

点击左下角头像，在账号菜单创建或切换子账号。手机端使用底部头像入口。无需
额外用户名密码；每个子账号继续使用原有管家和 worker，独立保留记忆、文件和
工作记录，切换不会停止其它账号的工作。子账号共用主账号余额，不占真人名额。

需要同时更新支持子账号的 Blade OAuth 和 BA。PA 只在服务端保存运行凭据，
切换时替换当前 PA 会话并重新加载界面，同时通知其它已打开窗口重新加载。HTTP 请求和实时重连携带界面当前账号；服务端拒绝与会话不符的请求，防止旧窗口将输入发给新账号。OAuth 的账号 ID 与 BA 本地用户 ID 分开
记录。现有登录会话的管理者取原账号，不将其重新解释成任意子账号的管理权。

本期不提供多级子账号、归属转让、主账号文件或第三方授权的自动共享；机器人
在当前选中的子账号中连接，群聊激活、消息汇总与工作执行仍复用原机制。

### 我的助理

点击聊天区左上角「聊天」打开默认收起的左侧抽屉，可搜索并切换主会话与已有助理；需要时点击抽屉「助理」标题旁的加号，输入名字即可新建。每位助理使用单独的聊天记录和工作目录；改名保留历史与文件，下一条输入会带上当前名字。主会话的记忆、目标和工作界面不会自动带入。菜单中的「移除助理」会停止当前工作并隐藏入口，对话和文件仍保留。
