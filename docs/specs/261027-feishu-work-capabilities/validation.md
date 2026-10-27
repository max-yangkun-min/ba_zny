# 226 部署与验证（2026-10-27）

## 运行版本与保留项

沿用现有镜像，代码映射本地构建产物，无用户数据备份或重置。BA Go 源 `9cdeadc4c85bc44a8255e02c65f17a09ca802399`，PA/共享前端以 226 `deployment.json` 的 `pa_source` 及静态文件 hash 为准（含后续 UI 收尾），SW 源 `cc740ce8ad706b744994c554500e6324e4ae3d95`。后续 PR 主线合并只用于审查，不代表已部署该合并版本。

产物与哈希清单保存在 226 `/home/jige/feishu-work-capabilities-20261027/deployment.json`；全部映射文件哈希复核通过。BA 二进制 SHA256 `64bf620ccaf5c9b3baf6693191c7507e717d83b29e26368927745feb9407f072`；SW SHA256 `17b8dc5cebb0b3a093fb76ef876455b98acc5acc42532fad6e0f96adff0ecbfd`。PA dist/server 和编译后的 agent-client 同时映射，SDK 导出使用发布配置。

BA 8020 `/api/version` 返回 `codex-feishu-work-9cdeadc4c`、`min_sdk=1.1.1`；PA 3100 `/api/health` 与 SW 5130 `/health` 正常，相关容器 healthy。nginx 配置校验通过。runner 与用户沙盒容器 ID、启动时间及 runner 二进制均保持原样。现有登录、会话和五个已连接应用保留。根盘剩余约6.1GiB，清理本次上传的归档和已替换暂存二进制，不清理其它数据。

## 自动化验证

- SW 全部252新增操作的真实 SDK 离线派发矩阵、HTTP MCP、身份/引用隔离、独立 grant、AND/OR 权限、局部失败、取消和恢复、幂等及文件配额/过期/hash 回归通过。
- SW 全包 race（只排除已在未修改基线复现的 macOS Python Hook 资源限制旧用例）、全包 vet 通过。最后修改后的 feishu/server/managedfeishu 三包 race 再次通过；Linux CI 不排除该旧用例。
- BA feishu/sessionmcp race、server 定向 race、相关 vet；SDK8项、共享行为36项、PA授权8项、SW真实组件隔离6项通过。全部14个 workspace 类型检查、API/生成类型及相关生产构建通过。
- 独立审查反馈已处理，线上 PR3919/PR5 的 CI/review 单独跟踪，不把本地通过等同于线上完成。

## 真实页面验证

使用现有登录打开 `http://192.168.120.226:3100/` → 设置 → 连接器 → 飞书。重复通用头部和摘要已移除，主入口为添加能力、管理连接、遇到问题。原应用仍显示机器人发送、已接入助手、已开通2类4项操作。

点击添加能力会先自动核验；核验后当前应用无需新增审核的26项默认全部选中（消息21、通讯录1、应用4）。其余234项在“需审核 / 待确认”单独展示，本次均明确标为待飞书确认，未冒充官方免审结论。12个业务域具备对应执行器；不支持的本人发送/已读能力不能选择。

本轮浏览器没有提交新的授权、没有启停连接或订阅、没有发送真人消息。打开选择页不改变已启用能力。后续仅由用户在原生飞书页面确认所选本人能力，显式完成后启用；新权限被拒或需审批时保留其它有效能力。

## 待用户真实租户验收

本轮没有替用户完成新增 scope 的扫码、企业权限审核、可用范围配置和全部业务域的真实资源写入。SDK 离线矩阵证明固定路径、参数和身份派发，不能证明租户拥有对应资源或企业已批准权限。邮件/文档/任务等新增业务域需用用户实际有权限的数据验收；应用域限当前应用 Slash Command，会议域限会议详情/纪要等已接入操作。默认机器人发送，不开放本人发送和本人已读状态。

建议先开通默认所选能力，再逐项试联系人查询、机器人发送、自有文档读取/创建、任务与日历；失败时从“遇到问题”查看对应操作、平台错误码和请求号，不反复全量重授权。机器人收件人可用范围、入群状态及数据可见范围仍由飞书决定。

## 线上审查收口

- 补齐按钮类型与选择标签关联等前端检查，未改变轮询状态机；集成源5d66重新构建并同步两端静态资源。
- SW 新富文本发送、转发、合并转发、话题转发与旧文本发送/回复共享确认回执记录。各入口先持久化成功回执再补入Core；本地记录失败使用原request_id只补存，不重复调用平台。4类新操作与旧send/reply跨重启补存、群/私聊/未知会话元数据、无入站PA事件等回归通过；三包race与全仓vet通过。
- BA finish遇SW HTTP200但带结构化error时不提交本地启用/选择，回显最新本地停用状态，不伪造SW远端回滚。enabled/disabled×显式/默认选择、同时停用和后续成功重试持久重读回归，以及feishu/sessionmcp race、server定向race通过。
- 两项行为修复均更新226；相关容器healthy，实际容器二进制与清单hash一致，runner和沙盒ID/启动时间仍一致。清理仅限本任务已替换二进制和上传归档。
- 托管SW工具目录发现故障通过Host内部标记隔离为暂时不可用，普通MCP既有失败策略和父context取消语义保留。SW 401/403/503/transport的真实HTTP→生产gateway→runner Client.LazyTools回归证明其它来源与平台工具仍可搜索，恢复后沿用同PAT/connection/app；无runner生产代码改动。feishu/sessionmcp完整race、server定向race及相关vet通过，修复已更新226。

- 添加能力保留已有需审核/待确认选择，再合并新免审默认项；新核验撤销的权限仍归入待确认，不冒充免审。未关联应用的用户从帮助返回后仍可启动首连；真实共享组件回归覆盖既有选择保留/用户显式取消后保存、零免审默认项时实际点击 CTA 启动首连二维码；类型与共享生产构建通过。

## 2026-10-27 同步 main 冲突处理

同步 main `8b8153679`，保留后台任务、浏览器代理的 Go 所有权路由及飞书私有文件/授权/诊断路由。连接器 Context 按 main #3993 由 Go 生成，不恢复 Python 的已删除加载器；飞书公开 binding 的白名单、转义和缺失应用身份提示迁至 Go，引用归属与发送回执指导保持不变。

验证通过：Go 1.26 对 runner/serverapi、runner/context、host/feishu、host/sessionmcp 全包 race；server 的 Connector/Background/Browser 定向 race；serverapi/context/server vet；`uv run pytest host/tests/test_connector_context.py -q`（2 passed）；两个 Python 冲突文件的 ruff。Go 用例覆盖根/子会话身份注入、应用与连接替换、未知应用、凭证排除、转义和冻结 Context 不重复加载。未运行全仓回归，未部署或重启 226。
