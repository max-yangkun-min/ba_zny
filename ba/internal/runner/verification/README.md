# 恢复与模型切换的规则检查

本目录是开发验证，不进入产品启动链，也不要求部署安装 Lean、Java 或联网。`Runtime model` CI 在 runner 或模型检查脚本变化时执行证明、决策表核对及四个负对照。

- `Recovery.lean` 用 Lean 4.19.0 核验终态不重开、停止优先、未回答问题保持等待、接受的响应属于当前选择、已保存及未知工具不重发。没有 `sorry` 或新增公理。
- `recovery-cases.csv` 是 Lean 导出的全部 8 种恢复决策。`TestDurableRecoveryMatchesLeanDecisionTable` 将它们映射为真实历史，调用 Go 的 `RecoveryIntent`，防止模型与实现的决策表脱离。
- `Runtime.tla` / `Runtime.cfg` 用 TLC 1.8.0 枚举两个候选 worker、父子循环、一次切换和一次崩溃的交错。检查响应新鲜性、恢复时停止/问题优先、工具不重复投递，以及恢复动作弱公平时最终有 owner。
- `scripts/check_runtime_model.py` 还会分别移除四条保护，要求 TLC 给出对应反例，避免仅检查一个永远成立的模型。当前正确配置产生 19,537 个状态、5,824 个不同状态，搜索深度 18。

运行方式（工具从官方发行版单独安装，不随代码下载）：

```sh
uv run python scripts/check_runtime_model.py --tlc-jar /path/to/tla2tools.jar --lean /path/to/lean
cd ba
go test ./internal/runner -run TestDurableRecoveryMatchesLeanDecisionTable
```

## 证明边界

这不是整套 Go 代码的形式化证明。模型假定会话文件锁互斥、已成功返回的历史追加可靠、模型选择查询代表当前会话；不证明 Redis、文件系统、网络和外部工具实现。`SingleOwner` 只检查抽象 owner 的定义域，互斥由真实文件锁与进程测试验证。模型的公平性是假设恢复扫描最终执行，不承诺故障服务在固定时间恢复。

Lean 与 Go 的联系是穷尽决策表加历史映射测试，并非验证过的编译或自动精化。工作流归属、钩子继承、已验证最终提交与并行任务等待/回答交错未包含在这个小模型中，由实现故障测试验证。响应取消、旧响应丢弃、未知副作用、真实 SIGKILL、重复恢复及父子结果保留另由 `loop` 故障测试验证。窗口预算是保守估算，仍保留 provider 溢出的有限缩减；不会宣称精确 token 计量。

方法参考：[Lean 官方证明指南](https://docs.lean-lang.org/theorem_proving_in_lean4/)、[TLA+ 官方工具](https://github.com/tlaplus/tlaplus)。
