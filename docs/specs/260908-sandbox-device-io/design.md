# 显式配置单容器设备 IO 上限

Related to #2434、#2424。实现模型：`gpt-6-astra-low`。

## 范围与已确认决策

用户已确认：预算未配置、宿主不支持时保持沙盒可用，明确报告未隔离。首个只读核查宿主是 box；实际压测、部署另行授权。本实现不填默认吞吐或 IOPS，不把单容器上限称为宿主总预算或用户公平性，也不凭 Engine inspect 声称实际隔离成功。

创建和复用原来只有 CPU/内存等配置，没有 IO 限速。本切片提供管理员显式配置、持久化、daemon 绑定、应用及读回结果。宿主父 cgroup 总预算、用户多容器公平性、实际工作负载验收仍属 #2434 未完成工作。

## 配置入口与 API 语义

复用管理员 `GET/PUT /api/admin/sandbox-limits` 及 `sandbox.resource_limits` 设置，不增加环境变量、数据库表或面向普通用户的宿主设备表单。新增可选 `io_limits` 对象：

- `daemon_id`：目标 Docker `info.ID`，运行时精确比较；错配则不写任何 IO 参数。
- `devices`：最多 32 个不同的 `/dev/` 绝对设备路径，每项必须显式提供正整数 `read_bps/write_bps/read_iops/write_iops`。路径属于 daemon 宿主，不在 BA 进程中 stat 或解析符号链接。
- PUT 省略 `io_limits`：保留已保存的配置。CPU/内存表单不提交该字段，防止更新普通设置时清掉或用旧副本覆盖运维 IO 配置。
- PUT `io_limits: null`：停止主动管理 IO，保留容器已有的 Engine 规则，不将其误当成“恢复无限制”。
- 显式提供同一 `daemon_id` 和 `devices: []`：在下次创建/复用时清除该容器当前的设备 IO 限制。此操作由管理员明确发起；配置设备列表时同样由本策略完整管理四组设备限速，删除的旧设备发送 Rate=0。

运维应先核对设备归属和别名，不能给同一设备的多个别名重复分配额度；云盘、LVM、overlay/写回等实际能力另行验证。配置的是每个容器的上限，管理员必须从目标宿主总预算推导，不能拿现场进程写入速度当额定容量。

省略 IO 字段的合并在 RuntimeSandboxLimitsStore 内执行：对同一 preference 的原始 value 做数据库 CAS，已存在行使用条件 UPDATE，首次创建使用 INSERT ON CONFLICT DO NOTHING；冲突后重读并重试，避免跨 worker 的 CPU 表单覆盖并发保存的新 IO 策略。不新增数据库字段或迁移，不依赖进程内锁；持续争用时明确返回重试错误而非覆盖。

## 应用路径与状态

`SandboxResourceLimits` 经 `build_sandbox_config` 传给 provider。服务端向 Engine 注入持久设置读取器，长期会话 provider 在线程中读取当前持久 IO 配置，避免其他 worker 保存或延迟返回的旧请求把运行时带回旧额度；独立 Host 用法没有该读取器时仍使用当前引擎配置。不随模型配置替换而丢失。IO 非空时，新建与复用均直接调用 fresh client.info() 核对 daemon ID，不复用 CPU 探测的 60 秒缓存；因此 socket 指向另一 daemon 后不会在 TTL 内继续使用旧宿主设备路径。

新容器使用 Docker create 的 `device_read_bps/device_write_bps/device_read_iops/device_write_iops` 参数；启动命令是 `sleep infinity`，在安装 CLI、启动 daemon/browser 或执行用户命令前读回规则。IO 参数被明确拒绝时，记录 create_rejected 并移除 IO 参数重试；如果拒绝发生在 start 阶段，只清理该次 run 新建的、名称匹配且仍为 created 的容器，不触碰运行中的容器。缓存复用和重新发现的持久容器走同一个方法，先 reload 再比较；先前生效的相同规则不重复 update。CPU/内存更新路径仍独立运行，不改变它们原有的失败处理。

仅在 daemon 声明 cgroup v2 时尝试配置；四类设备限速能力标志显式 false 时保留未隔离状态。较新 Docker 已不返回这些过时标志，缺失不等于不支持，交由 create 返回结果判断。Engine update 使用与现有资源更新一致的原始 API，避免 docker-py 参数白名单遗漏。更新旧设备时显式发送 Rate=0，便于按旧规则对应设备解除内核限流。

`/info` 的能力字段是 `BlkioReadBpsDevice/BlkioWriteBpsDevice/BlkioReadIOpsDevice/BlkioWriteIOpsDevice`，与 HostConfig 的 `BlkioDeviceReadBps` 等字段分开映射。当前非空设备配置要求四个方向的额度都显式提供；清除时只核查实际存在规则、需要修改的方向，无关方向 false 不阻止清除，但仍保留四组 payload 的明确语义。

运行中容器的设备限速更新直到 Docker 29.6 / API 1.55 才得到支持；更旧版本虽然请求 schema 包含字段，实际会静默忽略。实现同时核对 ServerVersion 和客户端已协商 API 版本，旧环境遇到漂移记录 unsupported_update，不发送明知无效的更新、不自动重建或升级。已按 create 参数创建且读回一致的容器仍可复用。依据：[Docker 29 发布说明](https://docs.docker.com/engine/release-notes/29/)及 [moby #52651](https://github.com/moby/moby/pull/52651)。

每个 provider/容器记录最后观察到的 IO 状态，状态变化写入现有服务日志：

| 状态 | 含义 |
| --- | --- |
| `unisolated:not_configured` | 未配置主动管理策略；既有规则可能仍在 |
| `unisolated:daemon_mismatch` | 当前 daemon 与配置不一致，未写 IO 参数 |
| `unisolated:unsupported_cgroup` / `unsupported_io_controller` | 宿主未声明所需能力 |
| `unisolated:unsupported_update` | Engine/API 不支持运行中更新设备限速；需要升级或另行安排安全重建窗口 |
| `unisolated:create_rejected` | 创建时设备参数被拒绝，去掉 IO 参数重试以保持可用 |
| `unisolated:apply_failed` / `readback_mismatch` | 写入/读取失败，或 Engine 读回不一致；继续使用可能部分更新的现状 |
| `unisolated:application_interrupted` | 操作被取消，后台请求可能已应用；下次复用重新读取 |
| `configured_unverified` | Engine 四组设备限速读回与期望一致；内核及吞吐仍未验证 |
| `unisolated:explicitly_cleared` | 显式清除规则后读回无非零设备额度 |

这里的 unisolated 是“本实现无法确认完整 IO 隔离”，不意味着断言内核毫无约束。不会自动停止旧任务、重建容器或修改宿主 cgroup 拓扑。

## 覆盖与验证

模拟 Engine 验证配置应用、幂等复用、更换设备清除旧额度、显式清除、daemon 错配（含缓存仍指向旧 daemon 的 socket 切换）、控制器不支持、拒绝 update 和读回不一致。管理员路由验证持久化、普通表单保留策略、配置传入 runtime 和显式 null。使用独立数据库会话、barrier/Event 构造首次插入及既有行更新的并发竞态，验证 CAS 重试保留新 IO；另验证延迟 Engine apply 不会覆盖持久读取器。

运行相关 provider 回归确保 CPU/内存限制与容器初始化仍正确。内置 Web 仅变更管理员表单提交形态；无聊天/流式/历史事件、SDK 客户端方法或 Socket schema 变化。SDK 类型生成检查仍运行，确认不产生意外差异。

实际宿主 cgroup/io.stat、持续 BPS/IOPS、平台请求 p95/p99、用户任务推进、多用户公平性尚未验收。部署时需核查设备别名、buffered IO 写回归属与父组预算；不得将本 PR 作为 #2434 全部完成的证据。

## 只读宿主样本

2026-09-08 只读核查：box 的 rootful Docker 使用 cgroup v2/systemd；根及平台数据目录在 LVM/ext4 上，同一工作负载的 io.stat 出现逻辑设备与底层盘，不能相加计数。box 完整诊断受宿主 namespace 读取权限限制。用户允许的 ly-dev 备用宿主完成诊断：Docker 29.1.3，平台目录 stat 映射分区 253:1，但 io.stat 记录整盘 253:0；Docker 未提供 UpperDir，仍标未验证。容器与 system.slice 的 io.max 均为空。这些证据只证明当前配置/归属观察，不提供容量或 SLO 验收，也不替新配置选择设备。
