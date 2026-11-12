# PA 输入到首个模型 HTTP 请求

关联 #4470。目标是 50MB+/16000+ 行历史 prepare <50ms、常规 main/worker 温热发送到首个 LLM HTTP <1s；目标不能替代实测。最终整合数据另附验收记录，未达标场景保持开放。

## 取舍

PA 隐式设备上下文使用有界等待及短期快照，显式选择继续实时校验。忙碌期间到达的唤醒在本会话结束后重调度，不通过全局唤醒互相放大。冻结内容、设备、界面、时间与 requestId 不因重试重建。提交输入与账本更新保持同一已有 SQLite 事务，不嵌套事务。

队列通知按 session 合并、按 session 串行派发，独立后台扫描只作补偿；全局扫描不阻挡新通知。运行准备复用一次已读历史和 capabilities。普通新输入已有准备时的模型选择；恢复必须刷新，运行中的配置通知与定期检查仍保留。

Python 历史缓存完整读取并验证前缀 XXH3-128 后只解析追加部分，复制索引保留旧快照不可变；截断、同大小改写和不完整尾行仍走完整恢复。**前缀读取、校验及索引复制仍是 O(N)**，只减少重复 JSON 解码。没有多层持久缓存、未经验证的前缀猜测或绕过完整性校验。历史原始记录保留无 id 控制行；Context、mode、run_spec 复用同一次分支快照，外部结果仅在实际模型可见投影中物化。文件/摘要工作沿已有 runner_read 线程边界，避免新增 event loop 同步 IO。

Go Writer 批量提交 Context 与用户输入，一次 fsync 成功后再按顺序发布；Redis Pipeline 保持每条事件原格式，仅合并通知。写失败截断并 fence 当前 writer；发布失败不撤销已持久化记录。带延迟 ChatStart hook 的既有顺序保留。RawMessage 的字段内存所有权直接转移，调用者仍拿深拷贝；文件按 stat 预分配，避免 ReadAll 几何增长和重复整段拷贝。

真实 profile 指向普通输入启动时两次 PendingQuestions 解码历史 run_spec。没有非 root loop_started 时，不可能有本实现支持恢复的冻结 child；直接返回，其他分支仍按原实现。Context 从后往前选取最新来源记录，仍验证 JSON 并保留压缩后的正向语义。Evidence 仅在没有字面字段名且没有 Unicode 转义时跳过解码，转义字段名继续完整解码。

## 验证边界

I1/I5：相同持久请求身份、队列实际 consumed、执行 id 与 PA ledger 对应。I2：连续三条输入及原生提问/恢复回归。I3：真实 app RPC send_user_message 回到 PA SQLite 时间线。I4：实时终态与持久执行、请求记录一致；批写必须在 fsync 后发布。Context 的旧快照、移除、diff、压缩、历史恢复和冻结请求归属由现有跨层回归检查。

内置 Web、扩展和嵌入宿主仍消费相同 SDK、事件格式与服务器持久历史；本 PR 不改变公开 SDK 发送 API，不承担 #4458 的统一 send 改造，也不部署镜像。SDK 持续重试与 PA drain/dispose 生命周期由并行 #4474 整合时保留。

## 性能方法与局限

手动入口：`tests/benchmarks/prepare_latency.py`、`tests/benchmarks/pa_latency.py`，Go 的 `BenchmarkLargeHistory` 与 `BenchmarkStartupHistory`。大历史不入库，保存在 `~/large-artifacts/ba-4470`；原始日志、基线失败及 profile 保存在 `/tmp/ba-4470-orchestration`。prepare 分开报告冷解析、全量 hash、追加刷新及完整 prepare；完整 prepare 自行包含一次追加后的刷新，不把单项耗时跨层相加。

正式 SandboxServiceProvider 通过 BSS 共享 HOME 的 cold_agents_md/_user_home_host_path 契约读取指令；夹具此前使用 RuntimeInstructionFS，每轮额外启动本地 Python，约43–50ms。夹具改为正式契约并实际读取 `.agents/AGENTS.md`，有热路径修改文件立即可见回归。**这不是本 PR 的生产优化收益**。仍保留真实指令读取，未直接 mock 指令内容。

隔离端到端穿过真实 PA SQLite、SDK、Go gateway 队列通知/dispatcher/command、Redis、Python prepare、Go runner、实际 POST /v1/chat/completions、app RPC 发布及 PA ledger。模型回复和沙盒由可控 fixture 提供；不是正式模型推理性能，也没有验证跨机器 BSS。初始 SDK 连接在计时前完成，首样本标为 cold-prepare；后续不预初始化指定新请求。既有历史的消费 cursor 仅在启动前设到已结束的历史边界，新输入全部真实消费。

现场 93.9MB/17217 行会话的 run_start 为822条/65.7MB，message5420条/15.65MB（user922/assistant2650/tool1848），context1908条/8.68MB，step_start2700、step_end2691，7次压缩、15个 archive；没有外部 `__FILE__` 引用。最后压缩后179行，61消息与36 Context。旧 v1 脱敏样本为94,383,547字节/17275行，825 run_start、5438 message、1921 Context。当时误认为保留全部协议语义，后发现 update_format、manual-compaction、时间与部分关联字段被全局字符串替换改变；这些点仅保留过程记录，不能用于最终代表性验收，也不能把修正夹具的差额计为生产收益。7MB 样本为现场短会话的已结束前缀，7,116,192字节/1174行。

此前16k user/58MB 压力样本首 HTTP 2309ms保留；早期夹具缺通知、全扫及导入旧消费等数据只说明夹具缺口，不计作产品收益。曾使用普通 x 脱敏及空白补长度的样本低估字符串解析成本，不能作为最终代表数据。一次嵌套 cProfile 的误采样作废，保留说明。faithful 94MB 优化前实测1681/997/1011ms，仍有温热样本超过1s，不以换 fixture 宣称通过。

## 基线失败

同一依赖、相同命令在未改基线20f658f53复现19个 Python 失败、123通过、1跳过（exit1），当前对应结果完全相同：5个历史 Context 时间信封断言、7个 prompt golden/section 断言、7个 reasoning candidate/max tokens 断言。完整 nodeID 与错误在 `python-base.log`、`python-step3-v3.log`，未放宽产品断言。原 PA process suite 两个 timestamp ask 识别问题同样复现于基线；fixture 仅按真实信封匹配末行 ask，与 #4477 共用最小修法。health 短暂503先 raise_for_status，复用原 HTTPError 等待，不吞业务失败。


## 完整扫描摘要与后续剖析

交接为短 BLAKE2b，本 PR 中间阶段为 SHA256；最终选用锁文件已有 xxhash 3.7.0，host 声明直接依赖。仅作进程内非安全缓存身份，不持久化、不用于鉴权/签名、不需旧摘要兼容。完整内容与完整已加载前缀均扫描，128位不降低原短摘要覆盖；仍 O(N)。94MB同机 SHA256 32–34ms、XXH3-128 8.7–9.5ms；完整 prepare（包含自身追加刷新）候选44.2/33.1/31.3/31.6/31.1/29.7ms，最终 head 另重测。

Context7 三次 unrestricted CLI 均 network fetch failed；改以官方 python-xxhash README/tests 与锁定版本类型核验 update、memoryview、hexdigest。frozen安装实际导入3.7.0并验证分块等价。锁定CPython3.12 Linux glibc/musl x86_64/aarch64、Windows amd64、macOS arm64 wheel URL均HEAD200；不代替平台实机运行。项目自己的 history 原生扩展继续编译验证。

整合9284699的94MB main warm为956/937/924/990/924/948/1128/923/931/982ms（cold1555、median942.5、nearest-rank p95/max1128），未稳定低于1s。worker完成每轮释放SDK，下一轮runtime热但SDK冷；额外约1818ms在入队前，不归给runner prepare。真实HTTP诊断Turns约1s、request evidence约0.8s。Turns profile1106ms/op、1.56GB分配，内部全读/全投影后分页40，不代表响应传输94MB。

mode只需已有分支Entry的kind/data，内部ModeResolver收口为类型化Entry，移除一次全分支MarshalJSON到map解码，保留原分支数量、mode与分页断言；候选bench降到821ms/op、1.12GB分配，尚非最终端到端结论。这没有省掉65MB run_spec解码：run_start无ID，原本不在主分支mode映射；显示投影早有裁剪，快照clone也仅浅复制。

RequestEvidence仍验证整个UTF8/完整JSONL、header、所有record kind与message role、所有匹配输入及冲突执行；只解身份字段，避免为一个请求分配无关冻结spec和metadata。损坏保持错误，不能推断未消费。没有新增缓存、跳过恢复订阅或人为保活worker。


## REST 与订阅使用一个快照边界

HTTP Turns 复用现有 runnerstream actor 的按 Context/status scope 隔离的 HistoryReducer，不新增 HTTP 历史缓存。鉴权先完成，分页、定位、插件证据扩边与 mode 沿同一规则；在 actor 内深复制选中页的可变嵌套字段，编码与网络写在 actor 外，不泄露 reducer 的可变 map/slice。root append 沿既有增量投影；rewind/replace/child 变化沿 Refresh 重建。对子日志或外部结果依赖，HTTP 保守地重新读取这些独立依赖、重新投影，只复用已验证 root 记录，不将此前成功页面作为失败兜底；该场景未声称获得完整缓存收益。

仅复用 reducer 后，94MB worker 温热 Turns 为37–43ms，但首HTTP仍1716/1844ms，入队前830/912ms、入队后886/932ms。SDK wrapper 确认 bootstrap 的 REST 后还串行等待从0开始的订阅回放；3轮出现129次 replaceFromHistory，包含旧终态恢复放大。只对订阅回放触发、无显式定位/重连revision参数的普通刷新合并在途工作。较新终态通过generation补跑，并保持整个修复在同一个 replaceQueue 项中，防止分页插到两次修复之间；失败保留成功页面，dispose 通过已有 lifetimeAbort 终止本地等待。真实epoch/runEpochReload、定位、实时终态保持独立。未修改统一 send。

可选 REST log_cursor 与选页来自同一完整快照，选最后封口 step_end/run_end/truncate，不选文件末行或 UI sequence，开放步骤后的记录/首条delta仍回放。epoch来自持久 truncate。TruncateTo记录seq=w.next+1/epoch+1；ImportHistory（含reset）保留旧序号及导入previous_high_log_seq高水位，写seq=high+1/epoch=maxEpoch+1。SDK只在新的LogCursor未接收任何delivery前seed一次；已有重连cursor和早到事件不会被晚到REST覆盖。订阅仍使用既有after_log_seq，initial retract与真实epoch/gap重载全部保留；没有增加握手、版本判断或请求参数。响应缺少可用边界时正常从0恢复。

验证包含实际Writer append、TruncateTo、ClearContents(true)+ImportHistory重置及开放步骤；冷/热/原子替换、owner/shared并发隔离、分页/定位、外部文件改变及读取失败、独立child改变与实时历史对比，另跑race。SDK覆盖初始seed后的retract补偿、snapshot后新record、已有cursor重连、开放step delta/new epoch、较新终态及失败在请求期间到达、失败恢复和dispose有界退出。


## 恢复元数据与已知队列状态

线上review发现封口游标若越过最后业务 run_end，会跳过SDK用于恢复 lastRun 的执行身份和结构化 submit_result。游标现在同时停在最后业务 run_end 之前，仍由原 chat:end 回放恢复该元数据，不向REST另加结果协议，且不依赖消息分页。manual compaction不替换业务终态；后续真实truncate/epoch仍必须回放。

b954ad7 的94MB worker cold1551ms、连续warm1143/1116/1118/1076/1092/1143/1221/1086/1082/1092ms，仍未达1s。游标使入队前降到2–8ms，缺口集中于入队后；该失败保留。真实Go整链路CPU profile（3点，包含HTTP及恢复，不将包装时长与CPU相加）中RequestEvidence占3.36s/17.48s，admit CPU共0.69s，wall约0.5s/次。

PA没有新输入时，原先在connect前的settleLedger不看已有SDK，刚accepted/pending也全读大历史，与准入争CPU。现在仅通过已有Hub.peek取得已完成bootstrap且connected的实例，先查原请求的可靠queue回执：pending仍保持pending，不当作消费或终态。not_found、unknown与无现存连接仍读取原请求的持久证据，丢失回执/断连不丢恢复能力。没有增加session缓存、网络预初始化或worker保活。


## 固定原始语料与巨大定位页

最终对照改用本地原始固定前缀，不再经过全局文本脱敏：同一现场文件前17275行、94,443,134字节。将它重新运行旧v1脚本后，SHA256与既有94,383,547字节样本逐字节一致（3b00eacbd4a22e870bf45c7a9d1f4e8a8aab7c9ff480b56de2f9038a8a08d0db），证明不是换用后来增长版本。原始正文只在本机large-artifacts受限文件中，不进Git、报告或外传；报告只列hash、分布、各点耗时和请求/执行身份。7MB/57MB是同一固定字节串的已结束前缀。

相同产品代码da0c1f94下，原始94MB prepare首点64.63ms，随后31.20/36.34/30.96/31.00/31.87ms；冷历史解析485.26ms、完整hash9.49ms独立列出，不能跨层相加。常规7/57/94MB main与worker各10温热点均有完整连续样本；首轮94MB worker另有1336/1148ms超标，附近同机语料统计可能争用，原样保留，不能抹除。正式原始快照下历史定位页约0.3MB/61–69ms，旧v1约500ms的差额不是生产优化。

16000-user/58MB压力样本首HTTP旧2309ms仍保留；da0c1f94新三点710/583/1599ms，完整消费、终态、发布与下一输入断言通过，但时延仍超标。1599ms输入期间上一轮from_entry_id=m0响应72,876,280字节，actor内编码耗时1629.9ms并阻挡同会话新工作。因此仅把页面选择及深detach留在actor内，完整JSON编码与网络移到actor外，不缩小定位窗口、不改cursor封口、不换压力历史。既有cloneProjection是JSON往返，不适合这个临界区；DetachTurns只复制投影JSON树中的map/slice/指针/RawMessage，Go不可变string共享，不新增缓存或生命周期。history_turns_actor与history_turns_encode分开计时，不能相加当作CPU收益。修后必须重跑真实压力，不能仅凭profile宣称通过。


## PA 产品调度补验

核心链脚本曾关闭wake/prepareMain、预置ensureConfiguration=true及空sendOptions，适合分解执行链，不能单独替代PA产品发送验收。新增独立pa-latency-production-path.ts（基准入口--production）保留真实Router.send/任务append→wake→dispatch、Engine.start及prepareMain，消费/执行/发布/下一输入仍按原身份断言，不调用私有process或retry绕调度。

warm前置是用户已经合法保存模型设置、已有会话。初始化配置仍实际GET/PATCH，经生产Python配置服务、Go Writer锁、MCP发现与应用RPC，不伪造配置版本；配置后的每次ensureConfiguration按生产规则短路或GET校验，worker真实释放/重连照常。模型目录/沙盒受控，预置test-model走真实RuntimeModelSettingsStore和ModelCatalogService校验；固定内部18021地址只在隔离夹具映射到自己的动态Go监听并带服务鉴权，不抢正式端口，不加产品开关。受控模型的send_user_message按真实持久MCP来源路由，曾固定pa来源的夹具失败严格保留而未放宽发布断言。

有限功能接线main/worker各3点及旧核心脚本回归均通过；此阶段未独占，数字不作性能结论。warm方法诊断独立观测配置确认约0.03ms、sendOptions约0.27ms、经snapshot和已连接会话的prepareMain约0.71ms；初始化GET约4ms、PATCH约82ms，不能与首HTTP跨层相加。完整94MB产品调度链另在稳定head独占测量，冷点、SDK状态与逐点证据分别报告；box正式产品仍待main beta部署验证。


## 冷SDK路径的状态查询与业务运行选择

生产PA脚本首次94MB worker十个温热点均SDK cold，为1453/1440/1440/1411/1444/1416/1488/1480/1420/1438ms，main对应892–931ms；结果未达标时保持Related。Node实际CPU profile主要idle，Go profile指向内部state：夹具仍testRootMetadataReader全量读取，正式server.go使用现有actor readRoot。夹具state与internal chat control改同一readRoot后，诊断warm1088/1100ms仍超标；这一接线修正不是生产优化收益。

余下实际CPU热点是ActiveBusinessRun先调用完整AnswerBranchEntries并解析所有旧run_spec。最新业务状态现在复用同一分支选择helper：先索引控制身份，按seq及原稳定排序的相同seq优先级检查候选end，只解析会影响选中结果的start.branch_tip。完整AnswerBranchEntries仍保留全部相关end；最新业务查询沿BusinessRunStatus忽略维护，不复制manual/economic规则。重复runID保留最后一个可见分支start的原语义；首条消息前start、无消息结束在rewind前后等逻辑仍由原ActiveBusinessRun逆向控制选择负责。派生索引只存单次调用栈，不是持久缓存，仍遍历控制记录，不声称O(1)。原始JSON/UTF8/请求证据校验没有放宽。

固定原始history的13个真实控制前缀与改前完整AnswerBranchEntries/ActiveBusinessRun结果逐字节JSON差分一致；临时基线比较器只留本地管理目录，不把原始数据路径放入产品。重复start边界、业务/问题/队列/共享投影race及runner等待/child/rewind/压缩相关回归通过。最终数字另在稳定head不带profile独占重测，不能凭CPU热点下降直接称验收通过。
