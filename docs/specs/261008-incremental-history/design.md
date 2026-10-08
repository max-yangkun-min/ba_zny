# 长历史追加与改写

对应 #3402，Related to #3400 / #3301。P1 #3412、P2 #3415 已合并。

## 用户收益与所有权

| 输入 | 做什么 | 用户得到什么 |
| --- | --- | --- |
| 普通 root 追加 | 保留 REST 历史 reducer 的状态，处理新增节点及注解，只发布受影响 turn 的独立快照 | 旧答案数量不增加每次追加的归约量 |
| 临时 token | 用 step、已落盘 message、业务 run 索引查边界 | 每个字无需反扫 root |
| rewind、truncate、文件替换、branch、compaction | 清除投影缓存，整份重建，沿 P2 retract / reload 通道更新客户端 | 恢复检查点后旧视图被移除 |
| 无父节点子日志后追加 root 节点 | REST 把这些子 turn 放在 root 末尾，新节点会改变旧序号，因此按顺序改写整份重建 | 与 REST 排序/序号一致 |
| 子日志独立变化 | 沿 P2 文件签名检查，整份重建 | 子任务回答无需等待 root 再写一条 |
| replay | 独立临时叠层，使用业务 run / 已落盘 message 索引 | 不影响普通对话持久历史 |

`HistoryReducer` 从既有 `buildTurnsFromEntries` 提取，REST 从选定的完整 snapshot 初始化，推送从相同 snapshot 初始化后 Append。message/tool/annotation 没有第二套规则。每个 context/status 权限域持有自己的 reducer 和不可变发布记录；owner 的 Context 不进入 viewer 缓存。临时 step 索引共享原始 entry，不保存用户脱敏结果。

追加只转换新增 entry；每个权限域只归约一次，订阅者用二分游标读取后缀。对同一批变更的最终快照放在返回首条 envelope，保留 P2 的半包重试语义。首次从旧游标接入允许一次完整 baseline 比较，普通追加不用 baseline。子日志及分支改写首版全部重建，不做局部修补。

## 升级与回滚

只改变 Go 内存状态，不改变 DB、JSONL、Redis 或 Socket.IO 格式。Go 重启丢弃缓存，SDK 重新认证/订阅，从 JSONL 重建，再恢复开放 step。runner 不随观看者断线停止；副作用不自动重发。Python worker 恢复、房间与辅助业务继续沿 P1/P2 的生命周期。

回滚恢复旧 server 与配套路由；当前追加的数据仍可读取，不需要数据迁移。Plugin Host 从期望清单恢复；插件升级等在途请求结束后停旧起新，强停中的调用可能失败。此项不改 Host 或插件数据库，Host 故障不阻断普通聊天及沙盒。

## 验证与范围

定向 Go reducer / reader 用例验证逐批追加与 REST 全字段一致，以及长历史追加记录数、受影响 turn 数不增长。真实 box 隔离 Go→TS/Python SDK→REST 同源 JSONL 对照，补验不同显示名用户的房间广播/撤权；覆盖改写、重连、低频补齐和消费链。定向 Python process 验证既有 replay/历史协议，本机不跑 Python 全量，CI 执行。

本 PR 不做 #3400 容量压测、#3414 同名邀请、#3417 诊断 ACK 并发、新环境变量/版本校验、preview/正式部署、tag/release，也不扩展 daemon。验收结果和未验证组合另写 acceptance.md。
