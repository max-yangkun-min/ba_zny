# 会话控制台线上修复

关联 #2833、#2834；基线 main 6c19a49c8，原 PR #2817 已合并部署。两项同一 PR，分别提交实现，Related to #2815，不提前关闭整体验收。

## 已确认需求与边界

单机 BA + 沙盒，多个 Python worker。兼容现有沙盒，不回填旧业务历史，不重建线上容器。保留产品主题与动效；16:9 电脑外框、支架在框外。用户名、模型、思考强度常驻，悬停/键盘聚焦/触屏显示进入与停止；取消整卡点击详情弹窗。全屏默认显示身份，匿名展示为独立显式开关，匿名响应仍由服务端脱敏。

## 线上证据

prodapp v2610.0.0-beta.75：92 个旧沙盒全部无 blade.host_id，其中初次检查 17 个 running；Docker ping 与 stats 正常。全部 92 个都有用户标签及本部署 `/workspace/.builtin-skills` 对应的精确宿主挂载。原 collector 按 host 标签匹配 0 个。

业务采集起点 2026-09-17 08:42:46 UTC。抽查已入控制台的会话，起点后 run_timing 均为 paused，没有 completed/post_chat_followup 新成果，facts 为空。旧完成记录在采集起点之前，不回填。Token 指标为近 60 秒已结束调用输出 Token / 60，不是流式生成速度；无已结束调用时显示“暂无样本”，不再以醒目的 0 Token/s 暗示停止生成。仍展示真实的调用数、今日已采集完成轮次和成果数。

停止按钮在 2026-09-03 #2231 已被删除；既有 REST stop 接口仍具备 owner/admin 鉴权。HTTP SessionRouteProxy 可将 `/api/sessions/{id}/stop` 转发到会话所属 worker，复用此链路，不增加停止协议或进程间通道。

## 实现

Go Docker collector 列举带 sandbox_type 的容器；匹配本节点标签的沿用原规则。无 host 标签的持久沙盒必须同时有用户标签，并将当前 BA 工作区的精确 `.builtin-skills` 宿主路径挂到 `/root/.agents/skills` 才接纳；带其他 host 标签的一律排除。容器内通过 Docker self inspect 的挂载关系解析工作区宿主路径，本机开发直接使用工作区绝对路径；不能验证就不采。容器列表已含 mounts，不为每个旧容器新增 inspect。归属与 session 的关联仍以当前节点 catalog 的用户标识为准。

模型选择使用执行入口既有的 off-thread history load，在同一次线程任务中附加一条 `console_selection` 元数据，无新增逐 Token 回调、请求、数据库列或第二次历史加载。只在已有 sandbox runtime binding 时写入；普通聊天、回答问题、直接子智能体续跑三条路径都接通。记录用户选择的 model/思考强度（未覆盖时继承会话已保存的思考开关，否则为模型默认），不是宣称供应商实际推理参数。追加失败不影响聊天。Go 增量 reader 同游标事务写入 selections，按时间取最新本节点记录，不把选择记录计为交互或成果；删除 session 时同步清除，匿名时移除模型与强度。

卡片宽高比固定，网格按可用宽度减少列数；默认 12 张一页，24/40 张允许滚动，不压缩成竖屏。按钮绝对定位不挤标题；触屏常显，键盘可聚焦。停止中禁用、失败可重试，状态变化后重置；进入会话仅对本人开放，管理员停止权限交由既有后端检查。列表同步显示名优先及操作入口。

## 验证要求

真实故障回归覆盖旧沙盒正确挂载、其他部署、其他节点、无用户与部署容器排除；本机归属不明确时拒绝。Go selection 乱序/其他节点事件不能覆盖最新选择、不污染业务计数；Python 选择注解不成为会话正文、记录故障不影响历史返回。复用 worker 路由测试验证停止不落在错误 worker。

浏览器验证普通/全屏/窄屏比例、内容无裁切、用户名模型强度、停止与失败重试、匿名切换、触屏/键盘、无弹窗。Python 记录开销需提供微基准，说明只代表本地文件，不代替线上完整压力验收。线上只读验证，不停止真实用户会话；本 PR 不部署。

## 验证证据（2026-09-17）

- 新 Go collector 经本机临时 SSH Unix socket 隧道只读连接 prodapp Docker（未改线上文件、未重启服务）：两轮均识别 92 个容器、17 个 running/fresh/memory samples，第二轮 17 个 CPU samples；耗时分别 864ms、742ms。宿主工作区路径使用已核验的 `/opt/box-deploy/workspace`。容器内自定位与工作区映射另以 prodapp Python 只读等价探针验证，识别 92/92；未声称已将新 Go 二进制部署进 BA。
- Go sandboxmetrics/sessionconsole/server 相关测试通过，涵盖旧沙盒筛选及选择投影。Python 选择记录、会话路由、活动租约、fork 工作区回归 37 passed。
- 本地真实 JSONL 100 次追加记录微基准：1,000 条历史 p50/p95 0.052/0.077ms；10,000 条历史 0.160/0.186ms。记录与既有历史加载共用一次 asyncio.to_thread，默认不增加串行线程提交；这不是线上全链路压力数据。
- Chromium 实际组件 + 明确模拟数据：普通/全屏/390px 卡片外框 16:9、无裁切；默认 12 卡及 24 卡模式已验证。停止成功、失败重试、键盘聚焦、320px 触屏常显操作、匿名切换、全屏保留用户名、无弹窗与零页面错误通过。
- 预览文件位于 `~/artifacts/260917-console-wide.png` 和 `260917-console-wide-mobile.png`；数据为模拟数据，不是线上吞吐。
- 停止相关 Socket.IO 回归另 7 passed；前端 Biome、TypeScript、production build 与 dist:check 通过，dist 34.4 MB，首屏静态闭包 3.98 MB。临时浏览器适配文件与 Docker 探针均已移除，不进入产品。
- 补验普通用户列表（服务端不返回 user_id）仍可进入/停止自己的会话；匿名开关切到列表继续携带 presentation=true，不显示身份或操作。Chromium 两条路径通过。

- Review 回归：console_selection 在 Python/Go 均注册为独立注解；Go 分支、搜索、检查点与历史投影共用分类，重载不改变原会话分支或下一条消息父节点。继承思考开关直接读取已加载 header，无额外历史 IO。
