# 恢复与模型切换的规则检查

本目录是开发验证，不进入产品启动链，也不要求部署安装 Lean、Java 或联网。[`Runtime model` 工作流](../../../../.github/workflows/runtime-model.yml) 每日定时或由开发者手动触发，执行证明、导出清单核对及七个负对照；普通 PR 不会因修改 runner 或模型检查脚本而自动触发它。Go 验证另行核验这些清单对应的实现行为。

修改恢复决策、控制命令或相关模型时，按影响范围在本地执行下列模型检查及对应 Go 用例，并在 PR 记录验证对应的提交、实际命令、结果和未覆盖项；确需云端环境时手动触发对应工作流并附运行记录。沿用仓库本地验证为主、云端轻检查的费用策略，每日回归不能代替提交前应做的本地验证。

- `Recovery.lean` 用 Lean 4.19.0 核验终态不重开、停止优先、未回答问题保持等待、接受的响应属于当前选择、已保存及未知工具不重发。没有 `sorry` 或新增公理。
- `recovery-cases.csv` 是 Lean 导出的全部 8 种恢复决策。`TestDurableRecoveryMatchesLeanDecisionTable` 将它们映射为真实历史，调用 Go 的 `RecoveryIntent`，防止模型与实现的决策表脱离。
- `Runtime.tla` / `Runtime.cfg` 用 TLC 1.8.0 枚举两个候选 worker、父子循环、一次切换和一次崩溃的交错。检查响应新鲜性、恢复时停止/问题优先、工具不重复投递，以及恢复动作弱公平时最终有 owner。
- `scripts/check_runtime_model.py` 还会分别移除四条保护，要求 TLC 给出对应反例，避免仅检查一个永远成立的模型。当前正确配置产生 19,537 个状态、5,824 个不同状态，搜索深度 18。
- `ControlRecovery.tla` / `.cfg` 表达停止命令排队、回执落盘、ACK、终态落盘及释放所有权之间的恢复窗口，以及根/子任务问题、两名候选 owner、一次恢复中再次崩溃和重复领取。执行依赖持续不可用时仍应收尾；当前产生 390 个状态、240 个不同状态，深度 10。
- `control-recovery-cases.csv` 对应新模型输出的全部 10 个初始崩溃位置。`TestRecoveryControlCrashPrefixesNeedNoExecutionDependencies` 逐项构造真实文件历史与 Redis 命令，调用 `Engine.Run`，验证执行依赖零调用、停止优先、问题可回答、无重复终态、不消费无关输入且释放文件锁。`IndependentControl` 负对照恢复旧依赖，重现无法收尾；`PersistBeforeAck` 和 `RespectEnd` 负对照分别检验停止回执与终态幂等。
- Go 再把每个逻辑前缀映射为正常尾部和中文字符写入一半的 UTF-8 尾部，共 20 个场景。`TestLiveRootReadsOnlyRecoverableUTF8Tail` 验证读取不修改文件、持锁修复不损坏完整前缀、完整行损坏和通用解析继续报错。字节截断不是 TLA+ 模型里的原子写入证明。

运行方式（工具从官方发行版单独安装，不随代码下载）：

```sh
uv run python scripts/check_runtime_model.py --tlc-jar /path/to/tla2tools.jar --lean /path/to/lean
cd ba
go test ./internal/runner -run TestDurableRecoveryMatchesLeanDecisionTable
go test ./internal/runner/loop -run '^TestRecoveryControl' -race
```

## 证明边界

这不是整套 Go 代码的形式化证明。模型假定会话文件锁互斥、已成功返回的历史追加可靠、模型选择查询代表当前会话；不证明 Redis、文件系统、网络和外部工具实现。`SingleOwner` 只检查抽象 owner 的定义域，互斥由真实文件锁与进程测试验证。模型的公平性是假设恢复扫描最终执行，不承诺故障服务在固定时间恢复。

Lean 与 Go 的联系是穷尽决策表加历史映射测试，并非验证过的编译或自动精化。控制模型的初始崩溃前缀与实现逐项对应，不表示每条可达轨迹都已在 Go 中执行；锁互斥、领取检查和可用配额仍为取得所有权的前提。工作流归属、钩子继承、已验证最终提交与并行任务等待/回答交错由实现故障测试验证。响应取消、旧响应丢弃、未知副作用、真实 SIGKILL、重复恢复及父子结果保留另由 `loop` 故障测试验证。窗口预算是保守估算，仍保留 provider 溢出的有限缩减；不会宣称精确 token 计量。

方法参考：[Lean 官方证明指南](https://docs.lean-lang.org/theorem_proving_in_lean4/)、[TLA+ 官方工具](https://github.com/tlaplus/tlaplus)。
