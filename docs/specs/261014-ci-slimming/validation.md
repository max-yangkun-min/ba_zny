# 本期验证证据

## 数量口径

同一机器、依赖与收集命令：`uv run pytest --collect-only -q -n 0`。

| 口径 | 原值 | 当前值 | 净减少 |
| --- | ---: | ---: | ---: |
| 同环境 PR 基准 ec34d7959 → 当前分支 | 7313 | 6260 | 1053（14.4%） |
| 用户最早记录的数量 → 当前分支 | 7305 | 6260 | 1045 |

基准 worktree 的额外提交 26c3c8b21 只增加手动 CI 采样入口，测试源码与 ec34d7959 一致。数字差异不作为提速依据。没有把删除的参数移进循环、skip 或另一个慢套件。

## 主要删减及保留

| 文件/组 | 原数量 | 当前数量 | 保留依据 |
| --- | ---: | ---: | --- |
| LLM repair | 269 | 38 | 有代表性的错误家族、幂等输入和真实 13 方言；所观测分支集合一致 |
| Docker provider | 85 | 6 | 旧 provider 无生产构造；BSS 仍消费的 CLI 路径发现保留 |
| Local provider | 45 | 3 | 保留使用 local 测试替身的当前 skill 执行/工作目录/锁隔离 |
| Python HTML runner fixture | 69 | 5 | 执行权在 Go；保留 Python 注册/协议约束与实际 Go fixture |
| 记忆 CRUD | 48 | 16 | 删除真实 API 已覆盖的重复 store CRUD，保留分页组合筛选与复杂更新 |
| 记忆 API | 54 | 33 | 正例收敛为真实持久化生命周期；权限、共享 override、输入隔离保留 |
| 群聊 store | 30 | 12 | API 已覆盖的 CRUD 删掉；序号分区、并发和游标邻接保留 |
| 资产注入 | 19 | 7 | 测当前 BSS 发布；只读绑定、摘要变化、缺失、幂等和 shared digest 保留 |
| browserd 重启 | 9 | 4 | 删除五个手抄脚本测试；四个实际实现回归迁移到 GrpcBrowserdController |

其余退役 Docker daemon/reaper/IO limit、Python 压缩/计划/本地发布、旧 Read 输出和纯声明断言理由见 [设计](design-full.md)。真实 Go、PG、原生、跨语言 wire、流式/历史、SDK、权限及支持平台 gate 保留。

## 已执行

- Ruff：core/host/server/tests/agent-kit-python 及本次修改的 Python 构建脚本通过。
- Pyright：0 errors、0 warnings、0 informations。
- Actionlint：五份修改的 workflow 通过。
- 消费路径：19 组真实 picomatch 路径；required gate：37 组成功/跳过/失败/取消组合通过，已选择 job 的 skipped 会失败。
- 原生编译：实际 548 模块成功；后续测试改动不再重复触发全量原生编译。
- 相关 provider/helper/browserd：118 passed、3 skipped；记忆流程：77 passed；纯 provision cache：10 passed。
- Python SDK 选择范围：122 passed、30 skipped，共 152；属于按修改少跑的数量，不计入净删除。
- Web/SDK/扩展：类型、构建、pack 消费、离线 smoke、首屏依赖递归检查已执行；生产首屏保持预算内。未采用额外并行调度。
- 首次默认串行回归（6261 个）：5966 passed、295 skipped、438.28 秒。review 后 clean 串行刷新（6260 个）：5965 passed、294 skipped、1 failed，409.26 秒；唯一失败来自 OAuth 固定 /tmp 数据库的跨 worktree 污染。改用 tmp_path 后整个 OAuth 文件 18 passed（2.17 秒），用 --store-durations 实测更新对应权重并规范化，--check 通过。保留失败记录，最终全量以最新 head 的六片 CI 为准。
- 最终六片为 1041/1042/1044/1044/1044/1044，加独立串行 1 精确覆盖 6260 个，无重复。串行例外已单独 1 passed。

Linux、PG、原生交付、定期 process、独立应用和 Windows 以本 PR 的实际 run 为准，创建后补入链接。三次优化后同范围 CI 样本尚未完成，不宣称平均提速，不关闭主 issue #3565。


## Review 修正的证据

完整安装与干净的按范围安装对同一 SDK 源码生成的 API 报告相同；源码层 typeof 属性查询不受无关全局测试重载影响。三个 SDK 的 api:check 通过。

真实 Linux host execution、当前 admitted owner 拒绝和 Linux helper 的 GNU find 目标：37 passed（7.83 秒）。测试替身读取完整 ps 身份，未将停止标记为完成，也未放宽产品预算。

定期 Go 静态检查既有告警由 #3609 跟踪，process 与静态检查分别判断。主 issue 的三次采样与原数量目标仍未完成。


## Protocol-only 消费校验

第二轮 review 指出后端协议单独修改时 SDK client 只安装却未完整检查。现已让该路径选择 agent-client 单测，并执行按依赖闭包的类型检查、构建及 client API 报告；无需内置 Web/React/Vue/扩展构建。7 个真实 Bash 消费选择组合通过，包含 protocol-only、protocol+client 去重和宿主/扩展/Vue 组合，Actionlint 通过。此前当前 head 的 SDK client 检查、Web、完整 Linux process 均已通过；更新后仍需最新 CI 与 review。


## 根 lint 配置的消费边界

第三轮 review 指出 biome.json/eslint.config.mjs 单独修改会漏跑。现在显式匹配这两份配置，aggregate Web gate 执行 lint/Chrome compatibility lint；仅配置时选择根项目的检查依赖，UI 单测/类型/构建与 SDK pack 不运行。混合源码修改继续选择原消费链，未知源码且无消费者时仍报错。根目录现有 package/TS/workspace/lock/scripts 输入已核对，未增加其他运行时配置。

10 个真实 Bash 选择组合、两个实际 picomatch 配置路径、根项目 --filter . 仅匹配根自身以及 Actionlint 验证通过。前一提交 641f79c 的全部 PR CI 通过，707410b 的完整 Linux process 172 passed、5 skipped（192.25 秒）；本次仅修改 lint 选择与说明，不改变测试或产品代码。最新 head 的 CI/review 继续以 PR 记录为准。
