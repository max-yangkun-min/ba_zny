# #3424 连续提问复用历史投影

#3400 的 B100 平台额外首字 P95 为3.55秒，后半段随历史增长变慢。Go采样中 runnerstream poll/project累计约28%、catchup约16%（有包含关系），源码确认最后订阅移除即销毁已建立的P3 reducer和step索引。领取循环每个run独立goroutine，没有固定runner并发槽；本项不调整并发。

| 时刻 | source / 私人订阅如何处理 |
| --- | --- |
| 最后一位订阅者离开 | 取消其发送队列；保留同一P3 source两分钟，期间无历史/Redis轮询。 |
| 新订阅进入 | 在registry锁下排队；重新校验权限、刷新权威JSONL，创建独立游标/发送队列；复用现有scope分开的reducer和step索引。 |
| 两分钟到期 | registry锁下确认没有订阅和排队命令再删除，避免丢弃刚进入的新订阅。 |
| root/child无变化 | 保留此前只读补齐结果；追加失效读缓存，改写沿P3规则重建投影。 |
| 不同观看者从不同游标恢复 | 最多缓存16种游标/scope补齐结果；达到上限清空补齐缓存，P3 reducer和step索引保留。 |
| Go关闭/重启 | Close释放所有source；首次订阅从JSONL初始化，缓存不是数据来源。 |

两分钟是短期思考/重连窗口，覆盖容量负载30–60秒间隔，不新增部署配置。source包含的展示scope保持隔离，授权结论和Socket游标始终属于新订阅，不跨用户沿用。原始JSONL、REST reducer、子日志修复、撤权与慢者策略保持现有规则。

验证：定向Go/race/vet；无sleep的到期/待订阅边界测试；真实TS SDK与REST逐字段对照，覆盖追加、重连、子日志及改写。容量由#3400在合并后同快照、模拟LLM、3分钟预热+20分钟稳态实测，功能测试或profile百分比不替代300人通过。

升级不改DB/JSONL/Redis格式，回到旧镜像无需迁移。观看重启不取消runner/插件在途请求，Plugin Host恢复、调用排空及新旧进程交替沿用现有机制。本PR不改Python prepare、runner上下文或插件业务，不扩展daemon、不更改SDK事件、不增加版本校验/环境变量/CI job。

实测：两个Go包完整test/race与vet通过；隔离pv2922基线原生Python+改后Go，真实TS SDK与REST逐字段对照通过，覆盖追加/丢帧/未发布终态、晚订阅、子日志、重连、trim、空闲后新订阅、AskUser/Context/tool/artifact、rewind、timing、分支、压缩、原子替换与截断。正式容量尚待合并后复测。
