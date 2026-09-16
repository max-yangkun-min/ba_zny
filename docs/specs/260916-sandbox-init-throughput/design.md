# 设计 · 沙盒会话启动不再拖垮聊天热路径

> Issue：https://github.com/blade-hq/blade-agent/issues/2792
> 依据：[`docs/benchmarks/mock-llm-pressure-summary.md`](../../benchmarks/mock-llm-pressure-summary.md)（该文档给出的优先级第 1、2 条就是本次处理的范围）

## 1. 问题

压测在中高并发下出现一个反常组合：

| cpu_cores | 并发 | events_nonzero_ratio | session_created_ratio | health_mean_ms | cpu_mean_pct |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 128 | **0.00** | 1.00 | 17.92 | 2.16 |
| 4 | 128 | **0.00** | 1.00 | 41.35 | **5.86** |
| 6 | 128 | 0.53 | 1.00 | 10.56 | 26.73 |

会话全部建出来了（`session_created_ratio = 1.00`），却几乎没有一个真正开始跑
（`events_nonzero_ratio = 0.00`），而 CPU 只有个位数。**加核心数不解决**——
压测文档自己的结论是「更像调度/排队/执行入口退化，而不是简单的 CPU 核心数不够」。

这个形态看起来像「还有富余」，实际是线程池满了。

## 2. 根因

两条，都在沙盒初始化链路上，互相叠加。

### 2.1 Docker 调用和聊天热路径抢同一个默认线程池

Docker SDK 是同步的，每次调用都要离开事件循环。沙盒模块有 **139 处
`asyncio.to_thread`**，全部落在 loop 的**默认** executor 上：

```
min(32, cpu_count + 4)   →   4 核容器 = 8 个线程
```

这个池子不是沙盒独占的。聊天热路径的 **44 处 `to_thread`**
（`orchestrator/` / `projections/` / `sessions/` 里的 JSONL 解析、投影构建、
prompt 组装）用的是同一个。

而两边的调用量完全不对等：起一个会话的容器要发十几次阻塞 Docker 调用，32 个
会话并发启动就有几百个工作项排在**每一次**聊天轮次前面。

模块里唯一的专用池 `_DOCKER_STREAM_EXECUTOR(max_workers=200)`
（`docker_exec.py:45`）只用在流式消费一处，初始化链一个都没用上。

### 2.2 每个新会话把 31.8 MB 二进制重传进已经在跑的容器

每次会话启动无条件 `put_archive`：

| 文件 | 大小 | 改动前的摘要标记 |
| --- | ---: | --- |
| `blade` | 12.7 MB | 无 |
| `browserd` | 6.8 MB | 有，但只用于判断要不要重启进程 |
| `appmirrord` | 6.1 MB | 同上 |
| `computer` | 6.1 MB | 无 |
| `chrome` | 0.13 MB | 无 |

**根因是缓存粒度和资源粒度对不上**：

| | 粒度 |
| --- | --- |
| 跳过判据 `DockerSandboxProvider._containers` / `_daemon_ready_containers` | **per session**（provider 由 `sandbox_provider_factory(root, session_id)` 按会话新建） |
| 持久容器本身 | **per (user_id, sandbox_type)** |

于是每个新会话的 provider 都是空缓存，走
`_ensure_persistent_container` 最长那条路径，把 31.8 MB 重新推进一个已经跑了
几小时的容器。而整条链罩在 `persistent_container_lock(user_id, sandbox_type)`
下串行，`MAX_RUNNING_SESSIONS = 10`，同一用户的会话启动逐个排队。

这里本来就有一个「变没变」的判断在算：`browserd` / `appmirrord` 各自在注入
**之前**读回 `.sha256` 标记（`_read_*_binary_digest`），但只拿去决定重不重启，
从不决定传不传。§3.2 解释了为什么最终没有复用这份标记。

### 2.3 实测分段成本

本机 OrbStack + `blade-sandbox:v0.0.26`，热缓存、空载：

```
containers.run                       159.3 ms
put_archive  blade       12.7 MB      39.8 ms
put_archive  browserd     6.8 MB      41.8 ms
put_archive  appmirrord   6.1 MB      21.8 ms
put_archive  computer     6.1 MB      32.0 ms
                        ─────────────────────
             合计 31.7 MB            135.3 ms
exec_run 单次（空命令）                 ~24 ms
```

## 3. 方案

### 3.1 Docker 专用线程池（`_docker_threads.py`）

新增 `docker_to_thread()`，签名与 `asyncio.to_thread` 一致，只换 executor：

```python
DOCKER_API_MAX_WORKERS = 64
_DOCKER_API_EXECUTOR = ThreadPoolExecutor(
    max_workers=DOCKER_API_MAX_WORKERS, thread_name_prefix="blade-docker-api"
)
```

**不变量：Docker API 调用不得落在默认 executor 上。** 由
`tests/test_docker_thread_pool.py` 用 AST 扫描钉住——只测几个调用点不够，这个
缺陷的形态就是「漏了某一处」。

三个刻意的选择：

- **64 是按「等」而不是按「算」定的。** 这些线程等 Docker daemon 应答时不持
  GIL，所以有意义的上界是「该同时压给 dockerd 多少请求」，不是核数。
- **SDK 的 `max_pool_size` 必须同步放大。** 默认 10；不改的话线程刚从 executor
  拿到位置就又堵在 urllib3 上，排队只是下移一层，而且 urllib3 会为超出的请求
  反复新建再丢弃连接，只在日志里留一行 `Connection pool is full`。两个数绑在
  同一个常量上。
- **`local.py`（本地子进程）和 `sandbox.py` 的 `_grep`（文件系统）不迁。** 不是
  它们把循环饿死的，迁过来只会让这个池子的容量规划失去意义。

模块级别名统一保留 `_to_thread` 这个名字——`tests/test_sandbox_docker_daemon.py`
和 `tests/test_phase2_regression.py` 按这个名字 monkeypatch。

#### 第二个池子：沙盒内 daemon 的 HTTP 等待

批量替换时最容易顺手扫进 Docker 池的，是那几个**根本不是 Docker 调用**的阻塞点：
appmirrord 的健康探测与 session token 登记（`httpx`，各带 2 秒超时）、以及
browserd 认证 resolver（内部会触发同一次登记）。它们跑在**命令执行前**的热路径上，
appmirrord 挂掉时会变成系统里最长、最频繁的等待。

放哪儿都不对，所以给它们第三个去处 `sandbox_http_to_thread`（32 线程）：

| 放在 | 后果 |
| --- | --- |
| 默认 executor | 饿死聊天热路径——正是本次要消除的东西 |
| Docker 池 | 饿死容器执行，**包括本该把 appmirrord 拉回来的那条恢复路径** |
| 自己的池 | 一个卡死的 daemon 只能占住自己的线程 |

32 比 Docker 池小是刻意的：每个用户容器只有一个 appmirrord，这里不存在扇出，
只需覆盖并发用户数，收紧上界能限制一个卡死的 daemon 能占住多少线程。

#### 不变量不是「模块里不许出现 asyncio.to_thread」

第一版的用例是这么写的，太粗：真正的规则是**每个线程派发都要落在和它性质相符的
池子里**。批量替换 `to_thread` 时最容易出的错，就是把非 Docker 的阻塞工作顺手扫
进 Docker 池——线上 review 连着两轮各抓到一处（appmirrord 的 httpx 登记、后台日志
读取，后者能涨到容器 2 GiB 预算）。

`tests/test_docker_thread_pool.py` 因此改成按**调用目标**分类：

- 长得像 Docker API 的（`container.*` / `client.*` / `api.*` / …）自动归类，必须走
  Docker 池；
- 其余目标必须在 `_NON_DOCKER_TARGETS` 里显式表态属于哪个池；
- **没登记的一律判失败**——新增调用得先想清楚它是哪一类，而不是等 review 抓；
- 登记了但已经没有对应调用的条目也判失败，免得这张表变成噪音。

扫描面同时从「文件名以 docker 开头」放开成「默认全扫、例外显式列出」：原先
`io_limits.py` 整个漏在外面，而它里面全是 Docker 调用。


### 3.2 判据统一：比对容器内的真实字节（`_docker_assets.py`）

把「这份文件在容器里已经是这个内容了吗」收敛成一个概念，而不是逐个注入点打补丁：

- `host_asset_digest(path)`：宿主文件 sha256，按 `(路径, size, mtime_ns)` 记忆。
  没有它，跳过路径仍要读 31.8 MB 才知道能跳过；按 size+mtime 做键是**重建的
  二进制和新挂载的 `dist/` 能自动失效**的原因，只按路径做键会继续吐旧摘要，把
  本该带着修复上去的那次注入压掉。
- `container_file_digests()`：容器内一次 `sha256sum`，返回每个路径的真实摘要。
  **只缓存宿主侧，容器侧每次重读**——缓存它等于把这里拒绝给标记文件的信任
  重新给回去。
- `put_assets_if_changed()`：读容器 → 比对 → 不同才传。

**mode 和摘要一起比**，因为它一起坏：`chmod -x /usr/local/bin/blade` 不改字节，
只看摘要会永远跳过，平台 CLI 静默不可用且没有任何东西指向原因。探测命令一次
输出 `<mode> <digest> <path>`，实测和只算摘要一样贵（59.8ms vs 58.6ms，同样一次
`exec`）。

**宿主摘要按 key 单飞、分块读**。原先 `read_bytes()` 整读：一个调用方没问题，
64 个就不行——冷缓存 + 高并发（正是本次针对的场景）下，Docker 池每个线程都可能
各持一份 12.7MB 的 `blade`。分块把单线程峰值压到一个 chunk，单飞让同一个文件只
算一遍，不同文件仍并行。

**上传本身也要有并发上界**。归档是一个 `bytes` 对象、活到 `put_archive` 返回，
单次在飞峰值约 64MB。上传是稀有路径（新容器、或镜像升级后每个用户的第一个会话），
但升级潮恰恰是它们扎堆的时候——不设上界的话 64 个 Docker 线程各持一份就上 GB。
信号量限 4，峰值压到约 250MB；代价是升级潮里最后一个要多等约 3 秒，比 OOM 划算。


#### 为什么不用标记文件

`browserd` / `appmirrord` 原本各自在二进制旁边落一份 `.sha256` 标记，读回来决定
要不要重启进程。拿它顺带决定要不要上传会更便宜（实测 5 轮中位 **19.8ms** vs
**45.4ms**），但是错的：

**标记文件在沙盒里，而智能体在沙盒里是 root。** 能覆盖 `/usr/local/bin/blade`
的就能在旁边写一份对得上的标记，宿主从此再也不会把正确的二进制推回去。

这不是假想的驻留能力：持久容器是**同一用户所有会话共用**的，一个被注入网页内容
攻陷的会话可以钉一份被改过的 `blade`，让它旁观该用户之后的每一个会话。本次替换掉
的那个无条件上传，恰好在每次会话启动时修掉了这件事——改成比对真实字节，既保住
这个修复，又照样跳过 31.8MB，代价只是复用路径上多 **26ms**（45.4 − 19.8）。

所以这里做的是**相对宿主副本的完整性校验，且修复是自动的**：字节对不上就用宿主
那份覆盖，两个 daemon 还会连带重启旧进程。它**不是**真实性校验——没有任何环节验
签名，宿主副本本身被替换的话会照样发下去。给这些产物做构建期签名是另一件事，本
方案不替代它。

所有失败都退回正常上传：文件不存在、读不了、镜像里没有 `sha256sum`、容器 exec
不可用。全新容器、镜像升级、宿主二进制重建也都长这个样子。

`browserd` / `appmirrord` 的跳过放在 `_inject_*_binary` 内部（多一个可选的
`previous_digest` 参数），不放在调用方：这两个函数本来就 owns「读宿主文件并给出
摘要」，把判断挪到外面会破坏测试依赖的接缝，返回值也仍要是真实摘要——
`_start_*_process` 的重启判定依赖它。现在重启判定和上传判定共用同一个值，而且
这个值来自真实字节，比原先的标记更准。

`blade` / `computer` / `chrome` 三个原本连标记都没有，一并纳入同一条路径。

## 4. 验证

### 4.1 真实容器实测

`blade-sandbox:v0.0.26`，31.9 MB 载荷：

| 场景 | 是否上传 | 耗时 |
| --- | --- | ---: |
| 首次（全新容器） | 是 | 175.1 ms |
| 复用第 2 / 3 / 4 次 | **否** | 86.0 / 71.8 / 64.2 ms |
| 沙盒内篡改字节 **+ 伪造标记文件** | **是** | 159.2 ms |
| 沙盒内 `chmod -x`（字节不变） | **是** | 190.7 ms |
| 修复之后 | **否** | 68.4 / 70.0 ms |

**复用路径每次会话启动省约 100 ms**。两个篡改场景都被覆盖回宿主那份（脚本直接
核对了容器内的 `mode` 与 `sha256sum`），伪造的标记不起任何作用；修复完成后重新
回到跳过。

另外验证了升级路径：宿主侧三个二进制换新后，下一次会话启动推进去（容器内摘要
全变），**再之后的会话不再重复推**。

#### 为什么不把字节拉回宿主校验

线上 review 提过：容器里的 `sh` / `stat` / `sha256sum` 本身也能被 root 换掉，所以
容器内算出来的摘要不可信，建议改成 `get_archive` 拉回宿主再 hash。实测这条路被
「干脆别跳过」支配：

| 做法 | 中位耗时 |
| --- | ---: |
| 容器内 hash（当前） | 65.5 ms |
| 拉回宿主 hash | **184.7 ms** |
| 直接重传预构建的包 | 107.0 ms |

拉回宿主比容器内贵 2.8 倍，而完整的重传路径（含读宿主文件 + 打包）实测也就
175 ms——也就是说，为了这层保护要付的钱和「根本不做跳过」差不多，还多一套代码。

更根本的是这层保护本来就不存在：改动前那个无条件上传只覆盖 5 个文件，而沙盒的
整个根文件系统都是可写的。拿到 root 的攻击者可以改 `~/.bashrc`、换掉 `python` 或
`git`、在持久 HOME 卷里留钩子——这些以前不修、以后也不修。把这 5 个文件恢复回去
是上传恰好无条件带来的副作用，不是安全边界。

所以本次的定位写清楚：这是一个**缓存有效性判据**，挡得住低成本篡改（写一个 64
字节的伴生文件）、部分写入、`chmod`、镜像升级和误删；它挡不住、也不可能挡住一个
已被 root 攻陷的容器。真要让这几个二进制不可篡改，正确做法是把它们**只读挂载**
进容器（顺带连上传都省了），那条路在 §5 里。

### 4.2 回归

同一工作树、改动前后各跑一次全量（`-n 4 --dist loadfile`），失败集合完全一致，
无新增失败。

## 5. 本次不做

- **ready 缓存从 per-session 提到 per `(user, sandbox_type)`。** 那是 §2.2 的
  另一半——本次让重复注入变便宜，没有消除「每个新会话都要走一遍完整链路」。
- **把这几个二进制只读挂载进容器。** 这会一并解决上面那个「容器内摘要可被
  篡改」的根因，而且比任何校验都便宜——不可写就不需要校验，也不需要上传。
- **把这些二进制烘进沙盒镜像。** 运行时注入的现有理由是调试挂载
  （CLAUDE.md「`builtin/clis/blade-cli/` 改完必须重新构建 `dist/blade` 并挂载」）。
  烘进去之后运行时注入退化成「宿主比镜像新才注入」，判据可以直接复用本次的摘要。
- **`persistent_container_lock` 跨进程化。** 它是进程内 `asyncio.Lock`，多 worker
  下本就无效，属于多实例议题，不在本次范围。
- **容器创建本身的池化 / 预热。** 压测优先级第 2 条，`containers.run` 的 159 ms
  和镜像层展开都在那一侧。
