# 普通历史 JSON 跳过非有限数值扫描

关联 #3365、#2922、#3301。基线 ebbcd0f8d。既有网关诊断 normalizeNonFinite 累计占 6.55% CPU；该样本来自较早候选，实际容量收益需要重新验证。

normalizeNonFinite 目前逐字节扫描并复制所有数据，即使根本没有 NaN/Infinity。先用 bytes.Contains 查两个关键字，均不存在时直接返回输入。有关键字时沿用原扫描器，包括字符串内的关键字、转义、负 Infinity 和值边界；不增加兼容行为。

现有调用包括 Entry.MarshalJSON、valueMatchesRaw、ReadFrom 错误回退、containsNonFinite，全部只读取返回值，不写入。快速返回不复制切片，不改变数据所有权；输入由原调用者继续持有。历史加载、RunnerLog 和展示投影共享此函数，未改变 SDK 事件。

使用现有非有限值、标识、往返测试和 Go 包测试/vet；临时微基准比较普通与含关键字输入，再跑原生 preview 同负载。SDK90s/ACK35s及三轮分母不变。

本 PR 不修改 JSON 输出、字段、NaN/Infinity 规则、插件配置、数据库或预算。升级无需迁移，回退旧镜像继续读原数据，Plugin Host 恢复和在途请求沿用现有行为。未验证真实 LLM、客户插件、多主机和故障升级；原生容量验证排队中。
