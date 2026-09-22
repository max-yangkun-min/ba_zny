# HTTP 请求归因

基线 main 87fc8852f；完整交付 #2966，Related to #2963、#2545。

## 数据与信任边界

nginx 每次生成 32 位十六进制 request_id，覆盖向上游发送的 X-Request-ID；收到的合法 ID
仅作为 parent_request_id 记录。Go/Python 内部转发沿用 ID，直接访问时为缺失/非法 ID 生成
新 ID。ID 只用于关联，不授予权限，也不是来源真实性证明。

入口 JSON 日志记录真实连接 peer_ip 与 forwarded_for_claim，后者只保留合法 IP 字符形态，
不把内网地址自动当可信代理，不据此推导“已验证客户端 IP”。应用层 peer_ip 可能已经过
服务器代理头解析，仅是该层视角。Origin/Referer 仅保留 http(s) scheme+host+port，去掉
userinfo、路径、查询参数和 fragment。SDK/CLI 标识也是自报线索，不参与鉴权。

Go 在现有鉴权链拿到用户后填请求内记录；Python 从已有 request.state 的已鉴权 user
读取。鉴权前拒绝允许没有 user_id；不读取/解析新凭据，不二次认证或查库。应用日志不
写 Authorization、Cookie、token、env 或请求正文；不遍历任意请求头。路径不包含查询
参数；日志可含会话 ID，应按内部运维日志控制访问和保留期。

## 处理链

1. nginx edge 日志覆盖成功、拒绝、超时、客户端断开、WebSocket；记录 upstream地址、
   响应后端标识、总耗时和上游耗时。runtime、cluster、mess 三种入口配置均覆盖。
2. Go 与 Python 的纯 middleware 在完整响应结束时提交一条 http_access JSON 事件，
   带 component、worker/pid、request_id、路由模板/路径、会话、user_id、状态、耗时、
   来源声明和客户端标识。流式/SSE/polling 标记为 transport，不能当普通请求延迟。
3. 日志编码和输出通过进程级有界队列（4096条）后台执行；请求只提取有限字段并非阻塞
   入队。拥塞时丢记录并在恢复输出后报告丢弃数；不背压业务，不创建逐请求任务或查库。
   日志为 best effort，崩溃或进程退出可能丢失队尾，入口日志保留独立观察视角。
4. JS SDK、Python SDK、blade CLI 在平台请求声明 X-Blade-Client；服务端不校验该头，
   缺失也不拒绝。跨域预检允许该头；响应 X-Request-ID 可供浏览器读取。
5. 离线脚本按选定 component 归因（不跨层相加），按用户、来源、客户端、接口列排行，
   同时显示状态分布与耗时；原始日志可按 request_id/parent_request_id 串联。

不增加 Prometheus 的用户/IP/session 标签，不新增环境变量，不改变鉴权/限流策略。
不建设外部告警发送或自动封禁；不部署。存量 nginx error log/业务日志的全面敏感信息
治理继续由 #2545 跟进，本 PR 不声称覆盖它们。

## 验收

- Python ASGI/Go HTTP 测试覆盖请求ID、身份只从鉴权结果获取、早期拒绝、异常、流式，
  query/Referer 凭据不出现在新增记录中；伪造客户端字段不能变成 verified user。
- 三种 nginx 配置的来源字段、request_id 转发与语法验证；实际请求核验入口到应用关联。
- SDK 普通请求、上传与跨域预检不回归；旧客户端不要求增加任何头。
- 队列满和慢输出不阻塞请求；给出微基准和 Python event loop 对照证据。
- 离线脚本输入多层事件只统计选择的层，JSON错误/普通日志行可跳过，输出可回溯到ID。

## 覆盖面与交付切片

本 PR 完整关闭 #2966：入口日志、应用身份关联、SDK/CLI 来源声明、离线归因构成同一个
可验证的排障闭环。无需数据库迁移；无握手或版本校验；缺少新 header 时照常提供服务。
Python PAT 中间件与 cookie/JWT dependency、Go 本地鉴权与旧桥接均复用已有认证结果，
已有本地 key 记录可提供 key_id；无记录时留空，不记录 key 明文、hash、前后缀。

HTTP 包括 REST、上传、SSE 和 Socket.IO polling；WebSocket 升级/关闭由入口日志观察，
不逐帧记录，也不增加 Socket.IO 鉴权。来源头和 User-Agent 均是未验证声明。
同一 component 在跨实例转发时仍可能出现多条完成事件，精确统计公网入口流量应选最外
一层 edge；不能把不同实例/不同处理层直接加总。SDK client 标识只在平台请求中添加，
JS 记录现有 SDK_VERSION，Python SDK 与 CLI 先记录产品名，不新增版本读取机制。

分享 URL 和项目导出下载 URL 在 path 中携带凭据，三层均把 `/share/` 与
`/projects/export/download/` 后的部分替换为 `[redacted]`，包括 SPA 分享页面。
这不意味着可以清理所有用户自定义路径里的敏感内容；运维日志仍需访问控制和有限保留。

## 下次排查

在包含本改动的版本部署后，从仓库根目录执行（脚本也接受导出的本地日志文件）：

```sh
ssh prodapp 'docker logs --since 10m box-ba 2>&1' | \
  uv run python scripts/summarize_http_access.py --component python --top 20
```

先看 count / statuses / p95_ms，再按 user_id、key_id、来源域与 IP 声明、client_claim
缩小范围。结果保留 session 样例和 request_ids，用 ID 搜原始日志定位 worker；跨入口
用 parent_request_id 继续关联。Go 本地路由改用 `--component go`；入口拒绝、超时与静态
页面改用 `--component edge`。transport 请求不纳入应用普通请求 p95。
first_seen / last_seen 是完成时间 epoch；has_drops 表示所在进程曾丢日志，此时计数只是
下界。日志为本地 Docker stdout，不自动发外部通知、不自动封禁。

## 验证证据

- Python ASGI：成功、401、429、异常、SSE、非法关联 ID、伪造身份、查询/Referer/路径
  凭据脱敏、有界队列已满；汇总脚本单层过滤与状态/p95。
- Go：相同的身份/来源/ID 脱敏场景、流式 flush、队列丢弃；`go test -race` 检查相关包。
- runtime/cluster/mess 在本机 Docker nginx:alpine 中逐个 `nginx -t`；真实 runtime
  PUT 请求验证入口生成、上游透传、响应返回同一 ID，父 ID 与 Referer 来源正确。
- JS SDK 全包 363 个测试及 typecheck；Python SDK models/upload、Go CLI client 回归。
- 本机 Python 3.12，5 轮各 20,000 次 ASGI 调用，中位数 baseline 1.03 μs/request，
  归因 4.42 μs/request，满队列 4.86 μs/request；每 20 请求让出 event loop 时，
  ticker p99 分别 0.025 / 0.100 / 0.112 ms。满队列丢弃 100,000 条，队列容量不增长。
  这是热路径成本与满队列对照，不是生产吞吐量承诺；编码/输出独立在线程执行。

Review 补充：JS cookie refresh、Python SDK code exchange、CLI legacy MCP 的直接
HTTP 请求同样声明客户端标识；刷新保持 cookie-only，不复用会添加 bearer 的普通请求
头构建器。浏览器授权页导航与 Socket.IO 握手仍按原协议走，不要求自定义 HTTP 头；
平台内部 daemon 的升级/传输、PocketBase 管理及外部下载不归本次 SDK REST 标识范围。
