# 状态查询复用 P3 原始历史

子项 #3429，Related to #3400/#3301，基线0ccc40c46。前置 #3424/#3427 已合并。

完整100人轮1711/1711完成、额外首字P95 3.28秒未达3秒。前5分钟4.79秒、最后5分钟1.81秒；相同初始快照的短采样442/442、P95 1.07秒未复现慢峰，只作诊断。网关180秒采样146.58秒CPU，其中metadata10.07%、JSON20.22%、P3 actor29.12%（重叠）；长历史上一轮metadata23.87%。runner解析显著下降。本项减少实测重复工作，不承诺单一归因或容量结果。

## 所有权与接线

| 位置 | 行为 |
| --- | --- |
| sessions | 同一P3尾部parser增加raw入口；无变化返回，不seek/read；inode替换或缩短从头重建 |
| RunnerLogReader | 只保存不可变raw entries、原有step索引和reducer；投影复制新批次后解析外部结果，冷恢复前缀同样处理 |
| runnerStreamSource | root刷新集中失效cache/projection；RootMetadata只读root，不扫描子日志，不读取工具文件 |
| runnerstream actor | Query与subscribe/poll串行，共用一个source；查询返回值只含不可变快照；改写结果传回actor重置既有Redis位置 |
| Go gateway/server | internal state注入Query读取，移除该生产入口的整段metadata调用；服务鉴权、busy guard、branch/pending、replay判断继续按现有规则 |

原始entries发布后不再修改；后续append只追加，改写替换整个slice。HTTP仅只读记录和修改自己的History.ActiveBranch，因此与后续投影可并行。projection持有自己的message、Extra、rawKnown及指针副本。Query取消通过buffered结果返回，不写调用方的共享变量；无订阅查询也沿用两分钟空闲回收，没有后台轮询。

ReadRootMetadataAt仍供无P3 actor的后台结算、consumer等独立入口。没有全局metadata缓存、第二套parser或独立业务状态机。状态先读到改写时返回原有rebuilt信号，actor沿用pollAll相同的position重置，不需要额外长期状态位。

## 验证、升级与边界

两组实际回归：raw状态不依赖工具文件且投影恢复不污染缓存；查询复用订阅source、传递改写、取消查询。现有root追加/改写、child、pending、manual/replay、checkpoint与Socket.IO定向test/race/vet；隔离pv2922实际TS SDK逐字段对照REST和模拟工具/PPT/隔离。合并后同快照3分钟预热+20分钟稳态100轮，通过再200→300→500→800。容量失败继续定位；短轮及采样不作验收。

升级不改日志或数据库，内存source重启从JSONL重建，写入fsync和发布顺序不变；runner、Plugin Host在途调用仍按原有机制收尾。插件配置重启/升级排空/回滚不在本项改动内。没有新增环境变量、版本校验、CI job。

本 PR 不做什么：Python、UI、插件升级协议、全局消费者缓存、持久化保证调整。未验证真实LLM、ARM、离线、浏览器三宿主、多Go实例、无Cookie stock Python SDK、插件在途排空/新旧交替/回滚；同inode同大小改写的额外检测沿用P3边界，生产改写使用atomic或truncate。

Review确认的新会话创建窗口：索引已存在、history目录还未准备时，空元数据加guard不存在按created返回；目录已存在且空writer持锁仍busy=true。其他guard错误保留。旧head回归400，修复后200；不增加读取fallback或状态位。
