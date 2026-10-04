# Engine.Run 阶段抽取（#3271）

只抽函数，不改变普通 root run 的历史、事件、RunOutcome、错误分类、trace 或指标。`runState` 持有跨阶段变量；准备/准入、准入后输入、评审、单轮/模型、工具批次和收尾分别在同包阶段文件中。`Run` 为 85 行，只保留阶段顺序、具名 `runErr` 和生命周期 defer。

## 时序约束

- defer 注册顺序仍为 finishTrace → recover → tool.Close → RunEnd → review join，执行顺序相反。panic 时 review join 仍看到 nil runErr；未到达的阶段不注册后续 defer；错误收尾先关工具再 endOwned。
- ctx 的六处赋值保持原位置：RegistryToken、MCPToolSnapshot（resume 与公共路径）、planLock、CWDState、CallIdentity。workCtx 的 hook 配置注入也保持原时机。
- endOwned 仍按 snapshot → CWD → stopRenew → afterSnapshotOutcome → RecordObservedStop → EndWithOutcome 执行。stopRenew 使用 sync.Once，等待续租和 WatchStop 后才读取 observedStop。
- 准备失败/取消仍按原 Preclaim/Permanent 分类，没有 run_end、停止回执或 ACK；重复 resume 的 StartClaim 返回通过 `(finished, err)` 保留。
- fork 输入先复制成局部变量再启动 goroutine，等待整个相邻批次后才继续更新父回路。工具内 continue 保留批次含义；Stop hook 拒绝、headless 重试和补充输入返回“继续下一轮”，仍跳过 tools 指标。

## 验证与边界

| 阶段 | commit | runner 全量 |
|---|---|---|
| 原实现两个 panic 特征测试 | 2fe9886ad | 先前交付记录通过（loop 94.699s） |
| runState/闭包 | ce253dd98 | 本轮由后续各阶段全量覆盖，未单独复跑该旧提交 |
| 准备/准入/输入 | 131b2e3c2 | 通过（loop 101.981s） |
| review worker | bff4352ba | 通过（loop 115.697s） |
| 单轮/模型/工具 | 6a31ff9d5 | 通过（loop 106.132s） |
| 收尾 | 本 PR 最终提交 | 最终验证见 PR |

最终执行 runner 全量 race、关键 Stop/Cancel/Drain/Handoff/Resume/Panic/Admission/Binding/Pause/Compaction 用例五轮、`go vet ./...` 和 `make test`。新增测试仅为原实现上已通过的两个 panic 特征用例；所有既有测试保持不变。新旧实现字符串字面量的多重集合一致，逐项核对提前返回和 defer 顺序。

I1/I2/I5/I6/I7：不改投影或协议，不增版本校验、环境变量、Go→Python 回调或 Python 结构，不改 PR CI；I3/I4 所属测试分片和共享准备资源未修改。没有新增 fallback、默认值或兼容路径。child/workflow/child_resume 的签名、循环、提示文案均不改，也不引入状态机。

未实测真实 Redis、真实模型服务、测试 box、生产部署，以及真实服务故障与进程重启的组合；已有 miniredis/HTTP fixture 中的失败、停止、恢复和并发用例负责本轮行为验证。本机不跑 Python 全量回归，交给 PR CI。
