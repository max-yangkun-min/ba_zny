# 沙盒磁盘 IO 隔离：实施前置设计

关联：blade-agent #2434、#2424；blade-service-deployer #78。

状态：已提供只读诊断工具；用户已指定 box 为首个只读核查宿主，未配置预算或宿主不支持时保持可用并明确报告未隔离。实际压测与部署另行授权；限速实施仍待预算及迁移方案。不关闭 #2434。
代码核查基线：main `4b88c6736502d0a168e62f1864f3c4e1d3f3795a`。

## 问题与当前边界

模型下载、导入、量化是正常任务，但它们与平台数据库、会话文件争用设备时，可能让其他用户的请求超时。现场 118–140 MB/s 是进程写入样本，不能当作设备持续容量，更不能直接推导跨机器通用限速。

`host/src/blade_agent/host/sandbox/docker_container_create.py::_create_container` 只配置 CPU、内存、PID 和可写层容量；`storage_opt` 不限制带宽，也不约束 workspace bind mount 的设备 IO。
`docker.py::SandboxResourceLimits` 和 `host/_engine_helpers.py::build_sandbox_config` 只有单容器资源设置，尚无宿主预算、用户预算或设备归属。
`docker.py::_ensure_persistent_resource_limits` 对更新失败明确继续使用旧限制。这适用于当前资源策略，不能无讨论地扩成“严格 IO 隔离成功”。

部署 PR #78 只给 BA 增加 CPU 相对优先级、内存软保障、OOM 优先级；它没有 IO 保障。本方案的宿主配置应落在 blade-service-deployer，而不是已停止维护的 box-deploy。

## 先得到同一台 daemon 宿主的证据

设备归属必须在 Docker daemon 所在宿主采集。BA 进程所在机器、BA 容器文件系统、远程 Docker daemon 可以互不相同，禁止用 BA 内部同名路径的设备号代替宿主信息。

对目标环境记录以下信息，任何缺项都保留为“未验证”：

| 对象 | 必须确认的内容 |
| --- | --- |
| Docker | daemon 身份、rootful/rootless、版本、cgroup driver、v1/v2、Docker data root |
| 控制器 | 沙盒及预期父组所在层级、祖先是否启用 IO controller、实际委派权限 |
| 每个宿主数据路径 | 容器 overlay upperdir、workspace、用户 home/模型目录，以及只读或可写的 bind/volume（包括共享模型、数据集）；对应宿主 mount、文件系统、major:minor |
| 存储拓扑 | 分区、LVM/device-mapper、物理/虚拟盘的上下层关系；限流和统计选择同一有效层级 |
| 平台路径 | 数据库、会话/日志及其他服务是否与上述路径共用设备 |
| 实际归属 | 目标 workload 的 buffered/direct IO 是否进入预期容器/父组统计，后台写回是否被计入 |

只读取 Docker inspect 字段不能完成能力判定。overlay、远程文件系统、rootless 委派等组合必须实测；不支持的组合不能降级成无限 IO 后称为已隔离。读写共享 inode 的写回归属也必须包含在验证中。

Linux 的 cgroup v2 IO 文档说明了 `io.max`、`io.stat` 和写回归属；控制器启用及文件系统支持影响实际效果。依据：[Linux cgroup v2 文档](https://docs.kernel.org/admin-guide/cgroup-v2.html#io)。Docker 参数能表达设备带宽/IOPS 限制，但存在运行环境限制，字段被接受不等于业务 IO 已受控。依据：[Docker runtime constraints](https://docs.docker.com/engine/containers/run/#runtime-constraints-on-resources)。

## 推荐方向：宿主总预算先于单容器额度

每个共享设备分别测量顺序读写及随机 IO 下的持续能力，并记录读写混合时的平台基线。用已确认的服务延迟目标留出平台及其他宿主服务预算，再决定沙盒总预算和安全余量。吞吐与 IOPS 是独立约束；混合负载不能简单相加为额定容量。

建议在宿主上为所有 BA 沙盒建立独立父 cgroup，按设备约束其总 IO；平台服务放在其外。用户子组承载同一用户的全部容器，避免通过增加容器数量放大份额。单容器上限可以进一步约束尖峰，但不能替代总预算。多 BA 实例必须使用同一宿主预算和相同归属，不能按实例各发一份总额度。

这是待验证的部署设计，当前代码尚未实现父组和用户组管理。rootless、cgroup v1、无 IO 委派或无法证明写回受控的环境，先明确为未支持严格隔离，不自动创建权限更高的 helper。

同用户并发会话、不同 sandbox_type、临时沙盒、脱离会话存活的后台进程均须进入其所属预算。用户公平性需要在测量后选择用户级硬预算或经验证有效的相对权重；不预设所有设备上的 `BlkioWeight` 都有效。不把设备号、cgroup 路径这些宿主运维信息放进面向普通用户的运行时设置页。

## BA 接入与生命周期覆盖

| 入口 | 实施要求 |
| --- | --- |
| `_create_container` | 创建时绑定已确认的父组/设备策略；初始化命令执行前核对；API 拒绝时按已确认的可用性策略恢复，不能删掉 IO 参数后宣称已隔离 |
| 持久容器缓存命中 | `_ensure_persistent_container` 快路径也校验策略归属；不能只处理新建 |
| 持久容器重新发现/启动 | 启动前确认原有归属；归属不符与普通数值漂移分开处理 |
| 临时容器重启收养 | 当前 `_ensure_container` 直接走持久路径；仓库还留有 `_find_existing_session_container`，恢复使用它时必须经过同一验证，不能假定它是当前入口 |
| 后台进程、浏览器、daemon | 继承容器预算；不能以工具/进程为限流单位 |
| 多实例/重启 | 宿主策略是单一事实来源；重新核对实际组、设备、配置版本，不能只信旧标签 |

Docker 容器的父组选择不能假定支持运行中通过普通资源 update 迁移。既有容器需要单独设计迁移窗口，禁止为了补归属强杀运行中的用户任务；若最终需要重建，先确认可写层数据处置，不能当作无损升级。

策略读取、应用、读回和能力验证分别记录结果。日志应区分未配置、未支持、待迁移、更新失败、已核验，不将 inspect 一致记作端到端验收成功。取消应用操作之后必须重新读回，不能假定线程或 daemon 请求随协程取消而停止。

已确认的准入策略：未配置预算或宿主不支持时保持可用，明确报告未隔离，不静默声称成功。显式配置受支持策略后的更新失败与部分应用结果应单独报告，不能误归为“未配置”。对于运行中的旧容器，拒绝新命令不能消除已经运行的 IO。若要暂停/终止旧任务，需要明确的产品和运维决策，不能由本次补丁静默执行。现有 CPU/内存更新失败行为不在此改写。

## 待确认数值与验收

目前没有目标机器的冻结 SLO 或持续容量报告，以下值不得由实现者填一个默认数：

- 目标 daemon 宿主及纳入治理的设备、持续读写 BPS/IOPS 与测量条件。
- 平台和其他服务保留份额、沙盒总预算、安全余量、允许的用户并发及超配规则。
- 列表/历史请求的 p95、p99、错误率目标，以及用户模型任务最低推进要求。
- 旧容器不能无损迁移或策略更新失败时，允许继续旧任务、拒绝新任务还是安排停机窗口。

在得到这些值后，按新建、缓存复用、停止后重启、后端重启收养分别验收：

1. 单用户模型导入与其他用户列表/历史请求同时运行；记录实施前后同口径延迟及错误率。
2. 单用户多容器、多用户并发分别进行顺序大写和随机小写，兼测读写混合；检查用户任务持续推进。
3. 同时记录实际父组/容器控制参数、`io.stat` 增量和设备统计，观察足够长的持续窗口，排除页缓存短时吸收造成的假成功。
4. 注入控制器缺失、API 更新失败、取消与宿主重启；确认结果可观测且符合已批准的准入策略。
5. 确认原 CPU、内存和 PID 限制仍然存在；平台保留份额不能由沙盒数量增加突破。

本次文档没有运行真实机器压测，没有改生产 cgroup/sysctl，没有更新或重建 Docker 容器。下一步先完成宿主证据与策略确认，再分别交付部署父组准备、BA 生命周期接入和真实负载验收。该依赖链完成前，#2434 保持开放。

## 可执行的只读诊断

`scripts/diagnose_sandbox_io.py` 仅使用 Python 标准库和宿主 Docker CLI。运维人员在 daemon 宿主执行，指定正在运行的沙盒及平台数据的**宿主路径**：

```bash
python3 scripts/diagnose_sandbox_io.py <sandbox-container> --platform-path <host-data-dir>
```

rootless daemon 用 `--docker-socket` 显式选择它的本地 Unix socket。脚本不会沿用远端 Docker context，不会通过 SSH 自动连其他机器，不创建容器、不改参数、不触发负载。它核对运行 namespace 和容器 PID 的 cgroup ID，无法证明本机对应 daemon 时返回非零，不输出猜测的本机设备。

JSON 只提取设备映射、daemon 能力字段、IO 配置与实际容器/祖先 cgroup 文件，不输出容器环境变量。停止的容器、cgroup v1、只有子树可见、无块设备或未暴露 upperdir 都不会被视为已验证；rootless 不具备所需读取权限时保留失败。输出中的路径及容器名称仍属于内部运维信息。

只使用唯一的 `0::` membership 验证容器身份，不将 hybrid 层级中 v1 的容器 ID 套到其他 v2 组。每个 cgroup 文件保留 read/missing/unreadable 状态；容器退出导致组消失、文件不可读或 IO 控制器文件缺失时，祖先快照标为 incomplete。设备统计只保留原始分层记录，不能将 LVM 和底层物理盘的同一 IO 相加。

该工具只提供一次只读快照，不测容量、不证明写回归属，也不验证限速已生效。测试覆盖嵌套挂载、路径边界、mountinfo 空格转义、cgroup 子树遮蔽和非法路径，避免把错误设备/不完整祖先当作证据。

路径归属使用 Linux O_PATH 打开路径，以 fstat 和 `/proc/self/fdinfo/<fd>` 的 mnt_id 精确匹配 mountinfo；不按路径深度、设备相同或行顺序猜测活动挂载。O_PATH 不读取目标内容，也不阻塞在 FIFO 上。fdinfo 不可读、ID 缺失或不在快照中、设备/路径与快照不一致时返回 unverified。这样即使新 bind mount 隐藏了同设备上更深的旧子挂载，也不会拼接隐藏挂载的元数据；cgroup 挂载归属使用相同核对。

收集所有有宿主 Source 的 bind/volume，并保留 read_write 元数据；只读模型/数据集也会占用读带宽，不能排除。路径的 block_topology 从 `/sys/dev/block/<major:minor>` 递归核对 dev 字段，分区经 partition 元数据找到父盘，设备映射经 slaves 追踪下层设备。节点按设备号去重，关系保留为边，不累加各层 IO。例如 ly-dev 样本的分区 253:1 可关联到 io.stat 中的整盘 253:0。

链路循环、缺失/不可读的 sysfs 项、设备号不匹配或超过采集节点上限时，block_topology 标 incomplete，路径标 topology_incomplete，不报告 mapped。complete 只表示 sysfs 可见的分区/依赖链已读取完成，不表示已测得容量、完整云端物理拓扑或证实限速。回归使用实际 sysfs 符号链接布局覆盖分区、多层 DM、分支汇合去重、循环、缺失和权限失败。

空 slaves 不足以证明虚拟设备已到依赖链末端：loop/backing_file 存在时标 loop_backing_unresolved；其他 sysfs virtual/block 下的未知空 slaves 设备标 virtual_backing_unresolved。两者均保持 topology_incomplete，不扩展到文件后端发现。普通磁盘/virtio guest 磁盘可以作为当前 daemon 可见的叶节点。
