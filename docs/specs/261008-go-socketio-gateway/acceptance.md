# P1 功能验收记录

实现分支从 1c6304e07 开始，方案基线 f66b84f6c。box 使用独立 PostgreSQL 16、Redis 7、两 Python 业务 worker、独立 runner、两个 Go 网关及 nginx。主部署一直保持原镜像和运行进程。普通聊天使用可控模型服务；原生会话使用真实 CLI daemon 和可控 app-server 进程，验证连接、执行与历史链路，不评估提供商质量。

| 项目 | 结果与材料 |
| --- | --- |
| 聊天与 owner | JS headless、Python SDK、Go CLI、真实 Web/嵌入 ChatView/扩展 ExtensionChat 组件页面均完成；sid worker 与 session owner 不同时亦完成 |
| CLI 控制 | 修正 durable log 信封解码，按发送回执 run ID 忽略历史末态；当前 CLI 真实完成，控制队列满沿原 REST 补查 |
| 22 个业务入站 | 聊天 send/stop/compact、append、queue list/update/reorder/cancel/deliver/resume、会话 subscribe/batch/unsubscribe、GIS、ASR 三类、room 三类、board 两类均执行 |
| 排队与停止 | 更新版本、换序、取消、投递和恢复通过；12 秒回答进行时停止 ACK 21ms，7 条 queue 更新通知 |
| 手动整理 | 收到 accepted 回执与 live durable lifecycle；短历史产生 compaction_skipped 末态，权威 JSONL 同样记录；未验证长历史实际压缩效果 |
| GIS/看板/文件 | GIS 重复 message_id 返回幂等命中，历史回答完整；真实项目创建/任务通知/退订，真实文件 watcher 路径通知通过 |
| 两 Go 房间 | 两用户跨 Go 广播各一次、heartbeat/unsubscribe；双标签页移除后不再收到内容 |
| 踢人与暂时不可用 | 暂停仍在线的 Go，移除返回业务 503 且成员已撤权；恢复先执行排队踢人；重新邀请后可加入，再移除成功，两网关双标签页均无后续泄漏。实际 PG 直接软删、故意保留 Go 旧房间缓存时，Go join 被拒、后续房间内容不给旧成员；不依赖及时收到踢人命令 |
| polling sticky | 独立 nginx 两层入口模拟不同来源 IP，ip_hash 到两个 Go；Python 客户端 polling-only 在各实例连续订阅/退订三次成功。跨机器部署未测 |
| ASR | 两固定业务 worker 各收到 8 个二进制分片，12800 字节及顺序 1–8 完整，ready/final/closed 通过；模拟 PCM 与 ASR HTTP 服务 |
| 多人观看/权限 | owner 与另一用户 live/历史回答一致；观看者发送被拒，关闭分享后 REST 403 |
| 鉴权与准入 | bearer 优先、cookie、query token 拒绝、未知 namespace、公开 internal 阻断、旧 SDK 身份允许；10 个连接保持时普通 REST 正常。实际 PAT 新建握手与撤销后拒绝；跨来源 polling/WS 各三组合：应用 Cookie 拒绝、应用显式 token 允许、平台 Cookie 保留；临时鉴权失败 wire、预算和准入上限另由 Go 定向测试覆盖 |
| Stream 删空缺口 | 暂停 Go 后发布并 trim 到空，恢复关闭旧传输；实际 SDK 新 sid、重订阅、REST 权威补查，恢复后新回答正常 |
| Redis 短断 | 暂停 Redis 两秒后恢复，现有连接继续处理新回答；故障发生于空闲期 |
| Python worker 丢失 | 杀固定 worker、监督进程恢复；实际 SDK 重连后可发送，历史完整 |
| Go 租约/重启 | 暂停第二 Go 36 秒、TERM 重启；SDK 自动恢复，四轮用户消息各一次，副作用未重放；计划停止立即删除实例租约 |
| 在途升级 | 回答进行时 TERM/restart Go，runner 继续，SDK 补查完整回答，用户消息唯一 |
| 双向 ACK | 真实客户端入站回执和 binary 通过；桥定向测试确认只有实际客户端 ACK 才完成 callback、重复 ACK 无效，30 秒到期清理不假报完成。超时用受控计时器验证 |
| daemon/原生 | 单 worker 下真实 CLI daemon 聊天完成；真实 app-server 进程协议夹具的动态 delta/end，live 与 REST 均显示“原生通道正常”。多 worker daemon 的进程内 registry 问题沿用现有 #2957，已补充实测证据 |
| 回滚 | 同一新 PG/Redis/数据，恢复 1c6304e07 的 server/Go/旧 nginx 制品组合；当前 JS headless、Python SDK（polling 与 websocket）和当前 Go CLI 均完成。没有构建发布镜像，不称为完整原生旧镜像验收 |

材料位于开发机 `~/artifacts/3401-evidence/`。凭据、OAuth 临时身份与引导页不入库；浏览器退出隔离身份并移除引导页。验收脚本曾因旧 tunnel IP、runner network namespace、无效队列版本、权限及 sticky 夹具不正确失败，修正后重跑；不计入产品通过证据。

Go gateway/admission/auth/server race、Go CLI Linux vet、Python 桥/owner/房间/看板/鉴权等定向测试、server Ruff/Pyright、两条真实 Go→Python→SDK 历史一致性 process 门禁、前端全包生产构建通过。六分片 collection 并集无重复（7343）；串行例外单独通过。Python 全量由 PR CI 执行。

未验证安装后的扩展后台鉴权、真实麦克风/ASR/模型/Codex 提供商、多机/ARM/离线和完整原生新旧镜像、Redis 在途末态短断、实际许可到期和 30 秒浏览器 callback 超时的部署组合。多 worker daemon 由 #2957 跟踪，本项不扩展 daemon。容量与事件循环延迟统一留 #3400；本轮停止延迟只是功能交付证据。

第三轮于 09:41–09:51 UTC 占用 box，隔离容器与自有用户沙盒均停止，main `/api/version` 仍返回 2610.0.1，锁已释放。

第四轮权限复验：Go 私有房间以当前 DB 成员约束 join/输出，保留旧缓存和暂停实例均无内容泄漏；普通房间不增加 DB 查询。SQL 查询延迟和容量留 #3400。跨来源连接已在真实 Go/PG/Redis/Python 桥部署完成六组合验证。
