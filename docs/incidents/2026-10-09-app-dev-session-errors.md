# 2026-10-09 应用开发会话报错归类

会话：`2026-1009-0137-y4ana5wl`。依据 55 上 `session.jsonl` 的 470 条记录、BA/BSS 日志和用户沙盒现场检查。会话历史有 16 条明确标记失败的工具结果；另有若干 Bash 命令以退出码 0 返回，但输出中包含子命令失败。

| 类别 | 现场表现 | 原因 | 处理与验证 |
| --- | --- | --- | --- |
| 服务重启与并发 | 09:48 OS 解析用户连接被拒；10:12 BSS 文件 RPC 超时；10:13 BSS 重启期间 6 次 `UNAVAILABLE` | OS/BSS 重启窗口，以及 BSS 原先复用同一 daemon 连接处理并发请求 | BSS 改为每次操作独立连接，相关 Go 测试及 race 测试通过；后续部署选会话空闲时执行 |
| 沙盒回连 BA | `blade port list/acquire`、`blade ui`、后台任务状态多次 EOF | 沙盒内 `host.docker.internal` 由 DNS 解析到 `198.18.0.80`，并非 55 宿主网关 | BSS 新建容器加 `host.docker.internal:host-gateway`；旧容器复用或重启时自动无损补入网关地址。55 上移除映射后重启 BSS 实测可自动恢复，BA `/health` 返回 200 |
| 图片读取 | 三次 `Read` 报 `cannot identify image file` | BSS 传输的 PNG 完整，但 BA provider 缺少 `read_file_bytes`，把二进制先解码成 UTF-8 再编码 | BA 增加按字节读取；线上同一张 148815 字节截图经 BSS 读取和 Pillow 解码成功 |
| CLI 挂载冲突 | BA 重启后预热 `unlinkat /usr/local/bin/blade: device or resource busy`、浏览器 503 | BSS 将 CLI 只读 bind mount，BA 新镜像仍尝试按自身摘要覆盖挂载点 | BA 检测 CLI 挂载后不覆盖该文件；线上 `_ensure_container(force=True)` 与 browserd `/health` 均成功 |
| 参数与命令校验 | `Write` 的 `tags: 文档` 非法 JSON；两次 Bash 误报后台 `&` | 模型漏写引号；Bash 扫描器误读 here-doc 和 URL 查询参数 | BA 对 `Write.tags` 尾部裸词作限定修复，并修正 `&` 扫描；用历史原始参数在运行镜像内回放成功 |
| 应用开发过程 | 抓取脚本、TypeScript 编译、PocketBase 代理端口变化、旧 `.tgz` 实为 HTML、`Edit` 旧文本不匹配、`esbuild` 直接依赖检查失败 | 当前应用代码/测试数据或历史文件与预期不符 | Agent 在会话中迭代修复并完成应用验收；旧 `.tgz` 位于其它项目目录，未改动用户文件。动态 PocketBase 端口需要按技能说明重启 Vite 代理 |
| 镜像工具缺口 | 排错时 `file`、`xxd` 不存在 | 现有用户镜像 `v0.0.33` 未包含两项基础诊断工具 | 已加入迁移到 BSS 的下一版用户沙盒镜像输入；现有用户镜像不会自动升级 |

LLM Gateway 欠费报错按用户要求不处理。当前 BA/BSS 运行正常，用户容器及 `/root` 数据未重置。新的用户沙盒镜像尚未发布，需独立版本号和明确发布授权。

## 性能复测

同一台 55 上、同一个已运行用户沙盒、从 BA 容器顺序执行各 40 次。直接 Docker SDK `containers.get` 是旧 BA 路径的容器查询基线；BSS `EnsureRunning` 还包含 gRPC、Blade OS 用户目录核对、挂载校验和返回端口，因此这不是完整工具调用的等价对比。

| 路径 | 修改前 p50 / p95 | 修改后 p50 / p95 |
| --- | ---: | ---: |
| Docker `containers.get` | 1.33 / 1.80 ms | 1.04 / 1.31 ms |
| BSS `EnsureRunning` | 45.29 / 62.04 ms | 4.22 / 4.77 ms |

旧容器的 hosts 修补现在按容器启动时间缓存，同一次启动只执行一次；BSS 也改成复用一次 Docker Inspect 的结果填充两个端口。新建沙盒的冷启动和文件/命令端到端延迟尚未以等价负载测量，不能从此表推断整条链路谁更快。

## 247 线上 BA 直连与 55 BSS 对比

2026-10-09 在两台机器的 BA 容器内运行同类 Provider API；247 使用线上 `blade-agent:v2612.0.0-beta.8` 直连 Docker、`blade-sandbox:v0.0.33`，55 使用 BSS Provider、同为 `blade-sandbox:v0.0.33`。247 当时没有用户沙盒，测量用独立临时沙盒，结束后删除容器和临时目录；55 使用已运行的测试用户沙盒。各项为顺序调用，先预热，再取 p50/p95。

| 操作 | 247 BA 直连 Docker | 55 BA → BSS | 样本 |
| --- | ---: | ---: | ---: |
| 已运行容器 `_ensure_container` | 1.34 / 1.94 ms | 4.86 / 5.20 ms | 各 30 次 |
| 执行 `true` | 140.22 / 148.33 ms | 10.38 / 11.05 ms | 各 20 次 |
| 读取 `/etc/hostname` | 11.27 / 15.09 ms | 5.78 / 6.40 ms | 各 20 次 |

247 的 `BLADE_SANDBOX_DAEMON_ENABLED=false`，短命令经 Docker exec；55 的 BSS 启用了 file-daemon 快路径。55 的复用容器需多做 gRPC、OS 用户目录及挂载校验，因此比 247 直接路径慢约 3.5 ms。247 新建临时沙盒首次 `_ensure_container` 为 11.5 秒；55 测的是现有沙盒首次 Provider 访问（346 ms），两者不是同一冷启动场景，不能比较。两台机器 CPU 数（6/8）、BA 版本与当前负载也不同，这组数据代表各自当前部署，不是隔离环境下的同机 A/B 测试。

### 55 复用路径追加优化

BSS 从两次 Docker Inspect 改为一次后，完整 Provider 复用路径 p50 为 4.37 ms。分项测量显示：BSS 内部向 OS 解析用户目录 p50 2.34 ms，Docker Inspect p50 0.35 ms（各 100 次）。因此只在**已运行容器**复用时，对成功的 OS 目录解析结果缓存 1 秒；新建、停止后启动和重置仍实时解析。缓存命中仍验证目录存在、符号链接未越出用户根目录，并继续按本次 Docker Inspect 校验容器挂载。

部署后的完整 Provider 路径连续 50 次调用 p50 **2.03 ms**、p95 **2.33 ms**；缓存过期后首次调用 **4.97 ms**。相对 247 直连路径的 1.34 ms p50，连续复用差距约 0.69 ms。该缓存允许 OS 用户映射变更最多延迟 1 秒被热路径发现；这是延迟与即时一致性的明确取舍。
