# Preview 全功能回归修复

基线：`6de84d604`。实际环境 BA `v2612.0.0-beta.32`、PA `pa-v2610.0.0-beta.8`。本期按实际功能入口建立回归清单；可破坏的生命周期在同版镜像独立数据中验证，普通操作使用正式服务专用 QA 数据。页面可达、接口可读不能替代功能完成。

## 已确认问题与改动

### #3725 沙盒隐藏文件开关

SDK、内置 Web 及嵌入式文件视图已使用 `show_hidden=true`，Go 工作区入口在 BSS 代理路径忽略它。为既有文件代理增加可选的隐藏文件列表能力，BSS 实现它；普通列表默认继续隐藏点文件，显式打开后可查看，`.blade` 始终不出现在目录列表。原生远程电脑代理的契约不变。路径解析、跨用户约束和读写权限仍使用既有实现。不新增 RPC、Python 调用、配置或环境变量。

验证：请求开关传递到代理的 handler 回归、BSS 隐藏文件及内部目录回归；部署后在真实 BSS 沙盒复测 SDK 与 Web。

### #3726 PA 定时业务错误

Schedules 当前抛出普通 Error，tRPC 会把不存在、已删除、过期启动等业务拒绝误报为 500。由调度领域抛出 `ScheduleError`，只对明确业务拒绝分类；路由统一映射为 NOT_FOUND / BAD_REQUEST。工具仍调用同一调度能力，其他存储/编程异常继续上抛。没有数据库、调度时序、执行频率或权限语义变化。

验证：真实复现来自同版镜像独立数据，连接真实 preview BA 沙盒，覆盖静默脚本、非零脚本委派并交付；路由回归覆盖查询/更新/运行历史、跨用户、过期和已删除，以及未知内部异常。部署后复测状态码和提示。

## 边界

不启用部署关闭的公开共享，不重置真实用户历史，不更改全局邮件密钥或模型。完整回归结果及截图保存在 `~/artifacts/preview-full-regression-20261017`，最终报告发送用户指定邮箱；没有验证的外部依赖必须明确记录。

## #3728 已发布应用的公网地址

BA beta.33 的真实软件工厂发布已运行，但 `/apps` 列表显示裸宿主端口；发布域名配置和部署回执正常。`PublishService._analytics_app_to_dict` 将 Blade OS 的 `public_url` 丢弃，只返回 `service_url`。统一在领域投影中优先采用前者，为 Web 已发布列表及所有 API 消费者提供正确地址；无域名仍回退原服务地址，已删除条目仍空地址。不修改代理、鉴权、状态、schema、统计或配置。

Python 热路径只增加一次字典读取，不增加 IO、计算或等待。沿用列表回归，覆盖无域名、空域名、HTTPS 域名；复跑现有下线、刷新失败和部署状态测试。镜像部署后对实际 QA 应用检查列表、点击打开、交互与统计面板。

## #3731 控制台的现代运行观察

真实前台Bash已运行，但控制台标记未在运行，且BSS资源全部未关联。控制台仍读取Python时代的SQL活动租约，资源请求混用BA节点名与BSS主机标识；Go主运行也未向控制台提供完成轮次摘要。

- 运行状态只读现有Go runner Redis租约和runner心跳，按本节点workspace中的会话批量读取；不写租约、不唤醒沙盒、不依据可能过时的sessions.status认定live。Redis故障保留采集异常，不能归为idle。server复用已有runner Redis连接，并在启动采集goroutine前注入。退出先停止采集，再关闭连接。
- 移除已退出执行链的SQL lease查询及无用observed字段，不恢复旧Python写入。通过本地会话目录保留既有节点边界，远程无目录会话不入列。
- BSS连接对应本实例资源，不将BA node_id当BSS HostId过滤（preview分别为preview-app与box-host）。继续走gRPC，无Docker socket、exec或额外Python调用。
- 由RunHandle.AppendEnd在同一次run_end写入中提供既有控制台data摘要：timestamp/run_id/scope/start_reason/status。不写runner容器hostname，归属由本地workspace确定，避免网关与runner默认容器名不同而过滤。大输出只从首个64KiB片段抽取规范排序的摘要头，后续正文保持跳过和游标预算，不缓冲整条输出。仅控制台消费，SDK消息投影不变，不增加第二次持久写入。headless/压缩为internal，不计业务轮次；waiting映射既有paused，沿用等待恢复和稳定run_id去重。已存在的旧注释继续按原规则读取，不回填或改写历史。

针对真实bug验证：不存在SQL lease表也能读取活跃；本地/远程边界；Redis缺租约、失效心跳及故障；run_end单写及内部运行排除；完成/等待恢复/重复摘要计数。全量相关Go包、targeted race/vet后提PR。部署后实际运行卡片、管理员停止、资源关联及新完成轮次实测。采集仍为5秒旁路，新增两次批量Redis查询，不为每张卡串行请求；无Python event loop或用户DB事务内新增网络调用。

预验收：以当前改动构建只读采集器，在preview真实Redis/BSS上观察正在执行sleep180的专用QA会话2026-1017-0035-d57ad51l，实际返回state=live、resource_count=1。采集器使用独立临时缓存，未替换正式服务；正式版UI停止和完成计数仍须随beta验收。
