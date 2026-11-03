# PA 重构交付验证 · 2026-11-02

PR：[#4234](https://github.com/blade-hq/blade-agent/pull/4234)。公开验收入口：[pa.ly.bladeai.com.cn](https://pa.ly.bladeai.com.cn)。本期按 #4212–#4220 各提交一个实现 commit，真实验收发现的修复另列提交。

最新日常语言场景、首次失败及修复见 [普通用户验收](user-validation.md)。

以下先保留 beta.57 的工程验收基线；这些带有实现提示的场景不计入普通用户效果。本轮迭代使用过 box 的源码映射；最终已部署 beta.63、撤去映射并完成正式镜像复验，结果见普通用户验收。BA/公开 SDK 的执行机制沿用现有实现。

## 工程验收基线

| 能力 | 实际验证结果 |
| --- | --- |
| 角色与来源 | 管家直接完成无 goalId 的日常待办；两个目标负责人各自委派两名 worker，交付文件。目标追加、原生问题回答、停止及引用回复均实际消费；引用未带 goalId 仍回到原负责人。 |
| Whiteboard | 实际 BA run_spec 中，管家及两名负责人各保留全部 32 项管理工具，另有原生提问/计划工具；无 Bash、文件或浏览器执行工具。21 个 worker 会话均无 Whiteboard。完整快照经既有 ContextProjector 产生 changed/rehydrated。连续同内容输入后注入数保持 10。 |
| 记忆 | 四组固定输入及四次后续 Context 探针通过：背景、纠正、第三方引用、无新事实。首次偏好设置多问了一次规则确认；已计入交互记录。 |
| 事件 | SuperWork `9240bc500` 的真实 Core→Python Hook→持久 outbox→公开 PA，使用受控虚构消息。固定四例、两个接收者的 8 次语义判断全部正确。第一次条件措辞导致短回复漏判，换回固定 benchmark 条件后复测通过。 |
| 等待与 cron | 单次等待跨停机到期，12:04:09 UTC 到期、12:04:18.499 建立原任务续接，只有一次触发，taskId 不变、generation 递增。20:40 上海时间的真实 cron 读取文件、发布结果后停用，只有一次触发。 |
| 恢复与反思 | PA 重启、工具通道断开及到期漏执行均沿原工作恢复。SuperWork 首次入库后响应丢失，同一投递重试返回 duplicates=1/stored=0。另在消息提交后丢失工具响应，原执行完成，持久消息只有一条。保存了两条带真实 commandId/executionId 的方法反思。 |
| 持续交互 | 运行中追加沿原执行 `ex_b3094c1d5786` 消费，旧 generation 标为 steered，新 generation 完成。界面停止实际执行后进入 stopped，观察一分钟未重新创建；停止决定同步原负责人。收尾补上已完成任务保持终态的回归。 |
| 压缩与展示 | 真实自动压缩从 98,873 降至 22,431 tokens（77.3%），耗时 85.224 秒；下一输入重新收到完整 Whiteboard 并发布答案。桌面浏览器与 390px 移动视口均刷新通过，移动页面无横向溢出，资源请求全部同源。 |

beta.53 新 worker `2026-1102-1335-im4ph51e` 实际读取更新后的 external-events Skill，直接制作、核对并发布「事件处理记录.md」，再 submit_result 回管家。8 次工具调用中没有再委派；公开附件 HTTP 200、1145 字节，原文、来源与消息标识一致，两个目标保持完成。用户输入为 `434dccae-335a-4353-9826-527c3d1f2ecd`。

beta.54 的 worker 用 schedule_create 保存两分钟后的安排并交回本轮；13:44:39 UTC 到期在同一 worker/task 继续，generation 1→2，活动始终为 `f9a92f3e-0502-4711-a7cd-b96259738b3d`。执行 `ex_59a99521b0c2` 追加原文件后唯一发布，回执由管家消费。另以实际 delegate_task handler 验证 16,001/64,000 字符，目标行动和 worker 均保留完整指令；14 项目标回归通过。

消息 ACK 丢失场景：PA 用户输入 `e8574fe4-003b-4b37-812a-4243f71a9503`，runner 执行 `ex_f36fc60bb759`，唯一持久消息 `64cc179a-31ca-4a94-82f7-8044c85997e9`。故障脚本只丢弃一次已经提交的工具响应，随后恢复；最终容器使用原始入口命令。

## 早期 Flash Mod 基线（包含实现提示）

固定实际模型 `deepseek-4.1-flash`，high、thinking=true。每项均由模型开发，再由真实浏览器操作、刷新和持久数据核对。生成过程跨修复版本，不能把下表当作同一版本的速度对比；最终界面与业务路径在 beta.50 复核。

| 场景 | 生成/修复版本 | 耗时¹ | 工具调用 | 额外用户轮次 | 最终业务路径 |
| --- | --- | --- | --- | --- | --- |
| 创建客户跟进 | beta.44 | 7.4 分钟 | 59 | 1 | 两条客户、合计 2000、跟进状态及刷新保存通过 |
| 增加搜索 | beta.45–46 | 5.8 分钟 | 58 | 0 | 搜索/清空/刷新、原实例与数据源保留通过 |
| 嵌套布局 | beta.45–50 | 22.7 分钟 | 175 | 1 | 左客户、右对话/文件、目标抽屉开关、真实聊天与刷新通过 |
| 回款核对 | beta.45–46 | 6.9 分钟 | 56 | 0 | 5000/1000→2500；负数及超过合同额拒绝，旧数据和刷新保存通过 |
| 修复故障列表 | beta.46 | 7.5 分钟 | 63 | 0 | 先复现刷新丢失，再沿原实例/组件追加版本；持久事项无重复 |

¹ 用户请求入库至 worker 的真实 run_end，包含启动、预览和人工等待。无需额外确认或技术提示的首次成功为 **3/5**，最终 **5/5**。布局过程曾误用 live 绑定切换一次测试客户状态，已恢复；现有预览工具反馈和 Skill 已明确占位内容及测试作用域。其余调用、修订和各项操作证据保存在 `mod-benchmark.json`。记忆/Mod 的用量接口未返回 payload，标为 unavailable；事件语义判断保存真实 token 用量。

## 验证与证据

- PA 全部 **404 项**串行回归、生产 build/typecheck 通过。Go 实际装配 PA 工具目录、ContextProjector 回归通过。真实缺陷均补针对性检查，README/AGENTS 记录来源、角色和恢复不变量。
- 执行入口：`tests/pa-redesign-real-path.mjs`、`tests/pa-mod-real-browser.mjs`、`scripts/capture-runtime.mjs`；记忆/Mod 证据分别经 `check-memory-benchmark.mjs`、`check-mod-benchmark.mjs` 检查。
- 本地原始证据：`~/large-artifacts/pa-v2-e2e-261102`；box：`/home/ly/large-artifacts/pa-v2-delivery-261102`。包含请求/执行/问题身份、冻结输入、BA 原始 run_spec/Context、数据库回执、截图及故障记录。凭据及可能含 cookie 的浏览器 trace 保留在私有目录。
- 桌面/Android 桥接回归通过，并检查共同的 PA/SDK 消费链；原生宿主实机未测。本轮没有修改原生安装、进程或设备协议。SuperWork 以受控来源验收，没有连接真实飞书账号。

复测命令（仓库根目录，第一条在 PA 目录执行）：

```sh
(cd apps/personal-agent && ./node_modules/.bin/tsx --test --test-concurrency=1 tests/*.test.ts)
npx --yes pnpm@10.33.0 --dir web --filter @agent/personal-agent build
BLADE_PA_CYCLE_TEST=1 go -C ba test ./internal/host/sessionmcp -run TestPersonalAgentManagementToolsRemainReachable -count=1
go -C ba test ./internal/runner/context -count=1
```

## 数据与部署

原 SQLite 在线备份与附件/key 成对保存于 box 的 `before/`。在隔离副本、关闭网络的正式镜像内执行 `verify-data-upgrade.mjs`：原始 45 张表共享字段和 6 个文件摘要一致；后续版本的 73 张表与 6 个文件检查继续通过。真实测试重置发生在副本验证之后。

部署目录 `/opt/box-deploy/personal-agent`，使用基础 `compose.yaml`。回退时停止 PA，恢复同一备份的数据库、附件、key 与旧 Compose/镜像后启动。当前测试账号保留交付文件、三个 Mod 和完成的目标；一次安排已触发、周期安排已停用，便于复查。

此前部署：`pa-v2610.0.0-beta.57`，源码 `b7030258e193c8af79aca88b2cc92526b26f7692`，镜像 digest `sha256:02e1210f4a2b68b248a5cc585a2750e489e92fbf8a51397d48d94a9b733cfe4b`。beta.50 完成消息、周期、压缩、布局与停止复测；beta.51 补终态保持，beta.52 补调度批次筛选。最终升级副本再次通过，单次安排在 13:14:50 UTC 到期，原执行 `ex_66a863887cdc` 完成并唯一发布，随后正常输入与浏览器刷新通过。beta.53 完成 worker Skill 实测，beta.54 完成 worker schedule_create 原活动续接，beta.55 统一目标行动的输入容量，并再次完成升级副本、公开 PA 的真实输入/发布和浏览器刷新。最终代码 review 无新问题，全部审查项已处理。


用户反馈复测（beta.57）：Mod 标题/操作合入平台同一行，公开 PA 的桌面与 390px 视口中，顶栏底部和画布顶部均为 52px；模拟 Windows 标题栏后均为 88px。调整、设置、切换默认助手/Mod、放大退出与刷新通过，前后业务记录一致；标题栏为浏览器布局模拟，原生宿主实机仍未测。

三份业务 Skill 移除 submit_result 约定，交付与提问留在角色及执行模式中；BA 默认 Skill 未改。新 worker `2026-1102-1414-333ptdy2` 实际读取三份更新正文，均无 headless 工具依赖，按 worker 角色完成并 submit_result；执行 `ex_5682e457132f` 结束，管家收到结果。公开附件 HTTP 200、2016 字节，原文与来源完整。证据为 `beta57/header` 与 `beta57/skill-role`。本轮未重跑五项 Mod 模型生成，首次独立成功仍按原基线 3/5 记录。
