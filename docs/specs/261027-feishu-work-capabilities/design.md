# 设计

## 所有权与覆盖

SW `internal/feishu` 拥有能力目录、授权、凭据、平台执行、操作回执和审计。新的固定操作 manifest 从官方 SDK/API 定义提取具体路径、参数、身份和 scope；每项同时产生 Capability 与 MCP schema。禁止任意 URL/任意 shell 代理。BA `sessionmcp` 发现 SW 实际 tools/list 并注入当前私有 connection_id；Broker 依据返回目录映射工具与用户 finish 提交的能力集合，SW 再做实时权威校验。

BA/PA 共享 `DeviceConnection` 及 agent-client 类型，PA 保持独立应用工具/消息发布语义。SW web 复用同一 JSON 目录语义，不引入另一套静态权限事实。覆盖 BA 设置、PA 设置、PA 聊天卡片、SW 管理页，授权状态检查与授权轮询路径，机器人事件→SW→PA→BA→PA 原链路。

## 公开契约

保留既有 routes，扩展 View/Capability：

- Capability 新增 `category, category_name, tool_name, capability_id, approval, approval_evidence, effect, executable`。approval 为 `exempt/review_required/unknown`；status 继续是执行可用状态，不能互相替代。
- View 新增 `catalog_revision, domains, operations, current_step`。operations 同 Capability 结构；旧工具可映射同一个 capability_id。目录 revision 仅标识业务元数据，不做 SDK/server 握手准入。
- Permission 保留中文审批说明，新加 `approval_status, approval_evidence`。
- 授权计划增加 `ready_capabilities, user_authorization_capabilities, admin_review_capabilities, unknown_capabilities, unsupported_capabilities`，原 requested_scopes 保留。
- 新增 action `authorize` 进入自动授权推进：已有应用检查→本人授权；无应用先注册。poll 继续当前流程。页面显式 `finish` 提交启用集合，BA 的 enable 仅显式修改。接收绑定单独执行，已暂停订阅不自动恢复。
- `permissions` action 生成仅包含选定 scope 的官方开通入口；审核分类无权威信息时交给官方流程确认，不把 CLI recommend 误认为免审白名单。

## 授权隔离与恢复

同一授权请求合并当前可申请 scope，携带仍有效既有权限。应用权限未生效的项目独立待办，不妨碍已就绪项目。上游拒绝整批时保留其余状态与当前选择，允许按项目缩小重试，不重复创建应用。已确认同一用户的不同有效 grant 独立保留；每个操作必须从一枚真实 token 中取齐权限，不合并标签。淘汰旧 grant 同时要求 scope 覆盖、有效期不缩短和续期能力不丢失。

检查只反映实际 app scopes、实际 token scopes、订阅和事件证据。界面区分应用权限未生效、本人未授权、内容不可访问、机器人可用范围/入群限制；不能把所有平台错误都升级为全连接失效。

## 执行与日志

固定 endpoint 与参数 schema；使用当前连接的显式 bearer，不使用 SDK 默认应用或自动取 token。写操作以请求号+内容摘要持久化，未知结果先查 operations_get，不盲重放。日志记录 app/user 身份归属、操作、实际 scope 核验、平台请求号、错误码和耗时；不保存 token、授权链接、授权码、请求正文。既有 90 天审计清理和分页继续使用，必要索引避免每次全表扫描。

## 发布与证据

用户已授权直接更新 226，沿用现有 compose 与源码/构建产物映射，无额外备份或重置。226 当前根盘余量约 6.1 GB，优先本地构建、同步小产物，只重建有变更服务。保留当前 runner 错名修复、PA 授权卡片与全部数据。单元验证包含类型/路径映射、身份隔离、部分授权和幂等；浏览器验证桌面与窄屏、真实入口和当前步骤。真实平台未授权能力不能以 mock 测试宣称已验收。


## 实现收口与验证

- 统一 authorize 使用官方 device flow 直接开通和确认所选用户 scope，不强迫先到开发后台开 app-user 权限。整批 invalid_scope 时按业务域隔离，保留最终可申请子集的一个 QR；仅 tenant 身份额外权限使用 scope-apply。待确认不等于免审，真正授予后再按平台证据展示。
- SW 新增252项固定typed业务操作、共263项MCP工具；实际tools/list约727KiB。BA只对自有managed SW适当放宽目录预算到512项/2MiB，其余MCP保持原预算；工具schema继续lazy加载，不全部注入模型。
- 文件经SW私有artifact二进制接口与BA既有会话files.read/files.write原语传输，owner/connection/app/参考来源检查早于文件读取和上传。默认20MiB单文件、256MiB/1000个临时文件、24小时过期；SHA256和长度校验后原子发布，PAT不入沙盒。
- 前端共享正式行为测试36项、PA相关8项、SW真实组件隔离6项；全部workspace类型检查、SDK/React/PA/BA/SW生产构建通过。静态旧9操作计数不再用来描述动态飞书能力。
- SW 252操作均通过固定SDK请求离线执行矩阵、真实HTTP MCP及跨身份/幂等/文件回归。完整Go race仅排除已经在未修改基线复现的Mac Python Hook资源限制旧用例，其余全包与vet通过；BA相关race/vet和SDK8项文件/授权测试通过。
- 独立审查修复取消后仍核验pending、短期授权淘汰可续期旧grant、结构化失败被自动finish吞掉、接收待首事件误导补权限等实际路径，并补对应回归。
- 真实平台新权限、企业审核和逐业务域写入尚待226用户验收，离线SDK矩阵不能替代真实资源访问与审批。
