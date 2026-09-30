# 主题协作设计

## 边界与数据所有权

主题仍为 ChatGroupRow，user_id 保留创建者信息，授权唯一依据为 chat_group_member.role。创建时在同事务写 owner；已有主题只补缺失 owner。PostgreSQL 使用迁移执行回填，SQLite 初始化采用现有单点准备规则或等价幂等 INSERT，不在每个 worker 全量改写。

新增 chat_group_member、chat_group_task、chat_group_asset，结构遵循 #3191–#3193。成员与任务主流程在 Python host/store + REST；资产读写在 Go 内完成，直接访问同一数据库和 workspace。两种实现共享角色语义并在代码中互指，不能让非成员区分对象是否存在。移除/删除/会话加入使用同一主题数据库行锁串行化，不能用进程内锁代替跨 worker 保障。

任务不复用 agent_board_task。任务编号在主题事务锁下取 max+1，数据库 (group_id,number) 唯一约束兜底，冲突至多重试一次。session_id 属于启动者私人会话，对其他成员返回空并给 agent_started 布尔值，避免泄露不可用会话标识。

## API 和 SDK

保持 /api/chat-groups 路径。列表增 role/member_count，session_count 仅统计调用者自己的会话。

- members: GET/POST /api/chat-groups/{id}/members，PATCH/DELETE /members/{user_id}；owner 管理，成员可自退出。
- tasks: GET/POST /api/chat-groups/{id}/tasks，PATCH/DELETE /tasks/{task_id}；创建可携带 start_agent。
- assets: Go 实现 /api/chat-groups/{id}/assets 及读取、上传、新建目录、删除子路由；独立 topic-agent 入口由 session_id 反推主题并复用同一存储。

前端通过 BladeClient/SDK 访问，不使用未认证原生 fetch。公开结构在 TS/Python SDK 与 OpenAPI 生成类型同步；不新增 SDK 版本门槛。资产子路由：GET/DELETE /assets/file?path=…；POST /assets/upload?path=… 使用 multipart file 与 message；POST /assets/folders 接收 {path}。智能体 GET/POST /api/topic-agent/files 及 GET /api/topic-agent/files/content 通过 session_id 定位，POST /api/topic-agent/files/submit 复制已有会话文件。说明采用 multipart 字段，避免 2000 字符中文说明撑爆代理 URI 上限。

## 资产存储

文件存在 WORKSPACE/topics/<topic_id>/files，引用路径相对该根目录。限制单文件 100MiB、路径最多 16 段、每段不超过 255 UTF-8 字节、完整路径最多 2048 UTF-8 字节；拒绝空路径（根列表除外）、绝对路径、..、控制字符和软链接。不能只做字符串前缀验证。

文件临时写入并原子替换后登记大小、哈希、提交者、会话、说明、时间。目录没有真实资产正文，空目录使用安全目录操作或元数据标记，具体方式与读取协议保持一致。所有写入口含网页、CLI、会话文件树均检查最新角色。

删除主题时，协作者会话脱钩与主题、成员、任务、资产元数据删除在同一事务提交；成功后才清理经验证的主题目录，不沿软链接递归。数据库失败时会话关联与资产文件保留。提交后的目录清理失败不回滚已完成的主题删除，日志记录残留路径供人工清理，API 已无法访问这些文件。多实例需要共享 workspace 卷，不新增独立存储配置。

## Context 与专用 @

新增 chat-group-assets 目录 contribution（diff），最多显示最近 100 个文件并注明总数；元数据说明单项最多 1000 字符、目录内容总量最多 24000 字符，使用现有投影机制去重。读取失败 Unavailable，移除主题时 Absent 清除已有投影。同步数据库/文件 IO 放线程或既有异步通道，不阻塞 Python 事件循环。

资产引用字段 topic_asset_refs: [{topic_id,path}]，SDK topicAssetRefs。最多 20 个不同引用，按 topic_id+path 去重；解析结果总体最多 16000 字符。只接受结构化身份，显示 label 不可信。发送时服务端验证会话拥有者、主题一致、路径与成员身份，从平台资产元数据读取最新信息并产生引用 contribution。元数据均作为资料性内容转义，CLI 参数用安全 shell quoting。

本条用户消息启动时冻结解析结果；AskUser 续跑和子智能体继承相同选择。新的用户消息默认空选择，必须让 projector 明确移除旧 contribution，而非仅停止加载。历史保留展示引用，不复用历史解析结果授权。Python/Go runner、REST/Socket/SDK、首条消息 bootstrap 都传相同字段和冻结结果；不实现通用 context_refs。

目录与显式引用分开，不用目录更新代替本轮引用语义。文件和知识库现有 @ 行为不变。

## 前端

按 #3190 的布局实现现有 @blade-hq/ui 与 Tailwind。原 Claude Design 源文件尚未取得，不声称逐像素对照验收。介绍/任务为主列，成员/我的对话/资产为右列，资产预览为可选最右列；窄屏堆叠。纯文本预览最多展示前 1 MiB，完整文件仍可下载；这是 UI 展示上限，不改变 100 MiB 上传上限。只读成员隐藏写控件，权限最终由服务端保证。自己的写操作立即刷新查询；其他协作者的变更在窗口重新聚焦或刷新时同步，本期不承诺实时推送、不新增轮询。姓名与会话仅呈现当前成员可见信息。

共享 @ 候选/药丸/序列化先进入 agent-react，首页与会话消费；UI 避免复制判断逻辑。提交按钮 loading 防重复，错误保留输入、可重试，不把候选接口 503 当空名单。预览引用目标为当前用户自己的同主题会话，未有可用会话则创建并预填。

## 助手开工

创建任务 start_agent=true 时服务端创建提交者的沙盒会话并复用现有启动入口。首条用户消息只含任务本身；介绍与资产独立 contributor 提供。发送失败保留任务并回退 todo，清空任务会话关联，报告明确错误；不新增工作流状态机、不自动重复业务操作。

## 覆盖面与测试

覆盖 REST/Socket/启动路径、TS/Python SDK、两个输入框、实时/历史、Python/Go runner、AskUser/fork；sandbox 支持，daemon 明确不支持新增能力。相关权限用真实测试数据库验证，不以按钮隐藏代替。

测试包括跨组织邀请、非成员404/低角色403、私有会话列表、移除/删除脱钩、旧 owner 回填、任务并发编号、路径/软链接/容量、原子覆盖、单消息引用清除及恢复、历史药丸、启动失败。Python 热路径检查线程卸载与重复查询。前端类型检查、相关组件测试、生产构建及首屏检查，Go 针对存储/路由/CLI 测试。真实三账号沙盒 E2E 需要实际 Docker 和身份环境；缺失时清楚记录，不用 mock 假装已验证。

## 交付

第一提交为本 spec。先以单分支集成保证完整性，最终可按独立可验收用户价值拆合理草稿 PR，避免仅按技术层拆分；不要求一 issue 一 PR。root 负责提交、推送、PR 和 CI。用户未授权合并或部署。
