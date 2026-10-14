# 按实际需求启动沙盒

## 目标与边界

纯聊天、平台工具与页面文件查询不得提前启动用户计算沙盒。命令、stdio 插件和真实执行的用户 hook 才启动；daemon 的既有准备语义不变。BA 工作基线为 4fe94139c，BSS 为 a2b035c。本期不改休眠策略、资源配额、部署配置或 SDK 协议。

## 所有权和调用链

- Python runner `/prepare` 只提供规格、资源目录与 Context。新增内部执行准备入口在首次容器操作时同步技能、CLI、browserd 和后台脚本，成功后返回容器 ID。失败不缓存，重试仍完成全部必要准备。
- Go Dispatcher 初始化不启动 sandbox；BSS Environment 首次 id/Execute 才调用内部准备入口。daemon 仍按现有 fence 方式准备。恢复、子任务与 hook 消费同一执行入口。
- Home/Workspace 指令读取使用已解析的 OS 共享目录；不把容器内任意路径转换成宿主机路径，不丢失首轮 AGENTS.md。IO 仍在线程池。
- BSS 增加 EnsureCreated：与 EnsureRunning 共享用户锁、目录验证、容器配置及创建逻辑，但不启动、探活、启动 runner daemon 或打开端口代理；已经运行的容器也不停止。
- BA 文件通道用 EnsureCreated 获得标识。删除容器内 realpath 预检查，使用 BSS 已有 workspace_root 下的原子目录句柄约束。目录打包、复制和上传同样复用 BSS 目录句柄文件实现，不进行容器内命令。
- stdio schema 在显式安装准备及新版本下载同步时采集，不传用户配置；按用户、来源和包 digest 存入 workspace/.plugin-tool-catalog。配置 revision 不进入目录 key，采集连接采集完成即关闭。搜索只读目录，缺失明确列入 unavailable_sources；配置未完成仍能查看 schema，实际调用继续检查配置和授权。HTTP/应用 MCP 保持实时 schema 发现。

## 验收与风险

1. 冷用户纯聊天、平台搜索和平台调用：EnsureRunning 为零。
2. Home/项目 AGENTS.md 首轮可见，容器无执行。
3. 首次 Bash/BgBash：必要资产和脚本齐全；准备失败可重试；取消沿用现有命令语义。
4. 文件列表/读取在从未创建、停止和运行状态下保持同一结果，并维持共享访问及符号链接隔离。
5. 首次与后续 stdio 工具发现、实际调用保留完整 schema 和实时授权。
6. BSS EnsureCreated 与 EnsureRunning 并发仍只有一个容器；文件请求不把运行中的容器停掉。

新增回归测试聚焦启动时机、资源准备重试、目录隔离和真实生命周期，不为字段或常量增加测试。Python 热路径删除远端执行等待，新增本地读取在线程池；实际 CPU/内存节省需真实部署测量，不以 mock 测试宣称。

## 当前验证证据

- Python：相关资源、目录、BSS provider、指令与 runner 用例 194 passed，1 skipped；ruff 通过。
- Go BA：execution、tools、serverapi、sessionmcp、server 的 race 回归和 vet 通过；runner/loop 回归通过（106 秒）。
- BSS：lifecycle、Docker driver 的 race 和 vet 通过；其他领域包 race 通过。全包 race 回归通过（依赖下载曾 unexpected EOF，切换备用代理后恢复）。
- 真实 Docker：冷创建、文件读写、启动复用、停止后冷文件读写和符号链接隔离通过；首次 bind source 未发布时先请求发布且不创建容器，发布后正常冷创建。
- 尚未进行真实 LLM 端到端负载压测，不声称已测得 CPU/内存节省。

协议依赖：先部署支持 EnsureCreated 的 BSS，再部署本期 BA；不增加旧 BSS 的启动 fallback。OS 共享目录支持完整冷文件访问；无法暴露宿主目录的命名卷仍使用已运行容器的原有 daemon 通道，本期不添加部署挂载配置。

采集失败不把安装包、独立 Skill 或配置表单一起判定为不可用；目录仍为缺失状态，搜索明确提示，重新启用或准备插件时重试。无搜索时自动回填。

采集作为安装准备后的后台任务执行，配置表单和包准备不等待冷启动。服务持有任务引用并在关闭时取消回收；采集使用独立超时容纳首次沙盒资产准备。回归验证配置请求在采集阻塞时仍立即返回。

首次实际 stdio 调用同样包含冷准备：统一连接入口为 stdio 保留 120 秒准备窗口；Go handler、runner client 和 Python publisher 对会执行或连接的请求统一使用 150 秒窗口。list/search-catalog/session-tools 仍使用短窗口，搜索不启动 stdio。已不可用来源在读取缓存前跳过，保留状态并继续提供其他来源工具。

最终入口补查：BSS provider 的浏览器 health/关闭标签、应用端口列表/申请/释放及周期观测统一使用只读 Lookup。未创建/停止返回 dormant 或空监听，元数据查询不唤醒且不延长活跃时间；实际打开浏览器面板的自愈保留。浏览器、端口及 runner 相关 Python 回归另有 272 passed。
