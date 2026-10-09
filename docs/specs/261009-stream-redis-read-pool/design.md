# 历史流读取的 Redis 并发

200人同时使用时，非阻塞历史流读取共用2条Redis连接，排队会卡住会话actor上的状态查询和订阅。Q200的网关10秒trace中，`readStream → ConnPool.Get → FastSemaphore.Acquire`累计等待150.75秒；这是多协程累计值。正式a3a6aa000/200额外首字P95 6.163秒，尚未达标。

|已有通道|改动|
|---|---|
|runnerstream非阻塞读取client|继承正常Redis选项，使用库的CPU默认池并发；保持MinIdleConns=0、ContextTimeoutEnabled|
|runnerstream通知client|继续独立，保持PoolSize=2|
|业务bridge、发布者、runner|沿用已有client与参数|

`XREAD Block=-1`保持非阻塞；没有每会话/每用户独占连接。连接只在并发请求时按既有池规则创建，不修改调用方options。P3源、缓存、scope隔离、会话actor顺序、SDK/REST结果和取消语义沿用原实现。不增加环境变量、超时或重试。

升级只重建网关内client；原runner和Plugin Host继续工作。网关关闭沿用已有取消和收尾，SDK重订阅从持久历史恢复。插件升级、在途调用交替不受本项影响。没有数据库变更，回旧镜像不改数据。

|验证|证据要求|
|---|---|
|Go定向完整/race/vet|runnerstream、socketiogateway及相关server通过|
|真实SDK=REST|追加、开放step、改写、分支、重连与首字ACK单条落盘一致|
|原生功能与容量|工具/PPT/隔离无错；合并后同快照/模拟LLM，3分钟预热+20分钟稳态100→200→300，失败继续诊断|

本项不扩大Python/PG池、不改runner并发/订阅预算、不处理#3432其他未定位短时失败、不承诺300已达标。通知小池与读取正常池分别承担原职责，没有新增状态或重复投影。配置差异不新增低价值常量测试，使用现有测试与真实并发证据。
