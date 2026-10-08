# #3427 持锁历史复用与运行状态读取

Bprime2/100全部1697条完成，但平台额外首字P95 4.32秒、入队到模型3.64秒，未过3秒。新main独立长历史采样：gateway ReadRootMetadataAt累计24%、ActiveBusinessRun16%；runner ReadFrom64%、Writer.Entries32%、ReadRootHistoryAt28%，包含关系不相加。此处不以CPU占比替代300人容量验收。

| 入口/时序 | 实现与边界 |
| --- | --- |
| OpenWriter | 现有修复/校验已逐行解析；保留原始Entry及P3文件身份/完整行游标。持锁根目录、序号与修复规则沿用原实现。 |
| Writer.Entries | 复用P3尾部ReadFrom解析函数；新记录只解码一次，返回深拷贝，不让调用方修改缓存；追加/错误都以磁盘记录为准。 |
| Writer.History / RunHandle.History | 从同一持锁writer取得历史，用同一受保护根目录按需加载工具结果；外部文件变化可见，原始缓存不被改写。runner接纳、启动转换、child返回、每步压缩判断、压缩恢复和后台通知都使用它。 |
| 原子truncate或文件缩短/替换 | P3相同inode/游标规则触发重建；truncate立即丢弃旧缓存，下次读重建。 |
| ActiveBusinessRun | 先比较候选run_start或对应run_end序号，只有可能取代最新业务状态才解析大run_spec。compaction、rewind、延迟终态和branch判断沿用原规则，没有另一份运行状态。 |
| Close/升级 | 释放内存记录；新writer从JSONL重建。没有数据库或日志迁移，旧镜像仍读同一数据。 |

流式P3、REST和模型历史共用原解析/分支规则。未修改SDK事件、权限和身份；不加跨会话缓存、配置、环境变量、版本校验和CI job。raw metadata状态接口仍整读，下一步以容量和采样决定是否继续处理，避免提前引入全局缓存。

append/fsync/publish先后顺序保持原样，缓存不能使未持久化记录提前发布。Plugin Host重启恢复、插件在途请求排空与新旧进程交替沿既有机制，普通聊天和沙盒没有增加Plugin Host依赖。daemon不扩展。

验收：Go定向/race/vet；缓存与完整文件解析逐字段比较、调用方修改、truncate继续追加、目录替换隔离、外部结果变化；已有运行状态时序用例。微基准使用仓库外overlay，不新增常量/证明删除类测试。真实SDK=REST及模拟工具调用功能验收后提交PR，CI/review通过合并，再由#3400完整稳态逐档复测。

覆盖面：runner非测试代码中的持锁root读取全部收敛到writer.History；仍按路径读取的ReadResume发生在领取前，没有writer，consumer读取也没有writer。两者保持各自读取边界，不引入跨进程/跨会话缓存。
