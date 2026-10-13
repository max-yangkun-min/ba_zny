# 验证记录

基线：`0040e3e33`。本期完整解决 #3512。

| 场景 | 证据 | 结果 |
| --- | --- | --- |
| 认证创建、UUID、不同资源身份、关闭个人记忆 | `tests/test_anonymous_sessions.py`，真实账号选择/provision + SQLite，创建阶段外部模型/沙盒服务使用 fixture | 通过 |
| 未登记 UUID、跨会话、账号/管理入口、用户配置写入拒绝 | Python HTTP 用例；Go `sessioncap` 和 auth chain 用例 | 通过 |
| Socket 单项与混合 batch 隔离、license 不绕过 | Go socket gateway/auth chain 用例 | 通过 |
| 工具环境仅有会话凭证；模型 profile 使用创建者 PAT 与 user header | `test_anonymous_tools_never_receive_creator_pat` | 通过 |
| Blade OS 已配置时匿名 HOME 仍在本地独立目录 | Python HOME 与 Go search workspace 用例 | 通过 |
| 自动回收不停止/删除匿名容器 | `test_anonymous_containers_are_not_reclaimed` | 通过 |
| 真实 Docker HOME 隔离与 provider 重建恢复 | 本地镜像 `mbp-recovery/s1-sandbox-991:20261002-s1-capacity`：两个独立容器，一边写入另一边不可见；disconnect 后新 provider 读取原内容。测试容器已清理 | 通过；验证存储/provider，不是全套 Go runner + 真模型联调 |
| 生产 Web 免登录聊天、刷新后历史、文件上传/列表，桌面与移动布局 | Chromium 加载实际 dist，协议 mock REST/Socket.IO，握手两次均为 UUID 会话凭证；截图 `~/artifacts/ba-anonymous-sessions/{desktop,mobile}.png` | 通过；模型输出和文件接口为 mock |
| 原有历史/流式与会话行为 | Python 相关回归：168 passed；创建/runner/回收/迁移组 115 passed + 2 skipped；订阅/历史/沙盒/环境组 67 passed + 2 skipped；最终创建组 25 passed | 通过；跳过项为既有环境标记 |
| SDK 行为与 React 生命周期 | agent-client 55 passed；agent-react hook 3 passed | 通过 |
| Go 相关包 | `go test ./internal/sessioncap ./internal/socketiogateway ./internal/auth ./internal/host/sessions ./internal/server` | 通过 |
| 类型/公开 API/构建/首屏 | 全 workspace typecheck、api:check、Socket types 生成无变化、生产 build、dist:check | 通过；首屏 3.97 MB，无重库进入静态闭包 |
| Python event loop | 200 次真实 SQLite capability 查找，并发 8，license mock：中位 0.60 ms、P95 1.09 ms，事件循环最大延迟 0.59 ms | DB 初始化与查询整体 `to_thread`；普通请求不增加 DB 查询 |
| lint | touched Python ruff、Biome、Chrome compat | 通过；前端仅既有 warnings |

未验证：生产 OAuth/模型服务、完整 Go runner 与新匿名接口的一体化真模型执行、生产 PostgreSQL 实例。迁移使用 ORM 对齐的新表，SQLite 实际升级已覆盖；CI/review 结果在 PR 中补充。未部署、未发版。

本轮补充：并发 10 次登记只有 6 次成功；创建者列表隔离、清理失败保留名额及成功删除释放名额已覆盖。真实 Docker 完成独立存储/恢复后，调用 owned teardown 验证容器和 HOME 移除后才释放端口。Python 相关 89 + 41 + 27 项通过；完整 React 797 passed、21 skipped；Go db revision、sessioncap、server、socketiogateway 通过。

Chromium 加载实际生产 dist：账号首页创建返回超限 409 后弹出 6 条管理列表、确认删除、删除后列表刷新，桌面/移动截图已检查；REST 接口使用协议 mock。

删除边界补验：清理中取消请求后仍完成删除并释放名额；Docker 清理失败则保留登记并解除临时 payload 阻断。新增匿名组共 10 项通过。

审查补充：匿名主动删除和初始化失败清理复用 `delete_session_owned`，连同队列、运行环境和搜索投影清理一起在取消安全的任务中完成。按账号认证的模型在分配会话前校验 runner 同一持久 PAT authority，无有效记录返回 422；固定凭证模型不要求账号 PAT。相关创建/daemon/MCP/看板删除回归 100 项通过，匿名组额外覆盖队列/env 清理和持久凭证校验。

未登记失败补验：每账号已有 6 条时，第七条失败删除 HOME/技能目录；登记前其他初始化失败也删除独立 HOME，不影响已有 6 条。创建/daemon/匿名回归 42 项通过，Pyright 通过。

文件安全补验：Go/Python capability 均拒绝 `serve`；Go 实际 SVG 文件读取保留文件类型并返回 CSP sandbox/nosniff。Chromium 控制组重现同源 SVG 脚本读取模拟账号 cookie；保护组的 document origin 为 null、脚本不执行、fetch 被 CSP 阻止、无账号请求。匿名组 13 项及 Go targeted capability/server 测试通过。

公开投影补验：Go/Python 匿名详情不返回 env、普通 owner 继续返回；私有 configuration 拒绝、反馈 PUT 只允许本会话精确路径；app-dev 在创建前拒绝。Python 创建/匿名组 35 项通过，完整 React 797 项通过。Chromium 生产 dist 强制账号模型目录/偏好 403，等待 6 秒、发送、刷新、再等待 6 秒仍可发送，历史和上传通过；请求记录不包含账号模型/偏好请求，确认采用轻量输入。

中间件补验：SDK 子客户端保留 commandTransport，提供匿名范围但不继承账号 token/socketToken；扩展匿名范围调用自身发送通道，普通账号发送映射仍通过。完整 SDK 654 项、扩展离线单测门禁（含两个 SDK contract 用例）、workspace 类型和公开 API 检查通过。
