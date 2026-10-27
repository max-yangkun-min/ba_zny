# 实施计划与验收记录

第二项 PR #4001 开出后，已完成本项实现与定向验收。只在 `perf/go-browser-proxy` 专用 worktree 修改；不操作其他 worktree 或既有业务容器。

- [x] 1. 核对 Python 全部 browser 路由、恢复时序、BSS镜像协议、现有Go helper和消费入口，形成需求/设计。
- [x] 2. 补齐只读Lookup和固定placement的浏览器端点/token读取，复用公共首页配置与内部transport。
  - _要求：R1、R3、R4、R5、R9_
- [x] 3. Go接管HTTP操作及WS数据通道；Python提供既有自愈的内部入口，公开wake保持原归属。
  - _要求：R2、R6、R7、R8、R10_
- [x] 4. 删除已迁Python公开入口和专属代码，更新路由所有权/nginx生成产物，完成相关回归、编译和整体审查。
- [ ] 5. 在授权隔离环境完成可用的真实BSS smoke；记录环境/SHA/未覆盖项，提交非draft PR并跟进CI/review。

## 验收矩阵

| 场景 | 应观察结果 | 证据/状态 |
| --- | --- | --- |
| owner、其他用户、会话不存在 | 原有200/403/404边界，拒绝前不访问BSS | Go HTTP/WS/gRPC 定向回归通过 |
| health，容器未创建/休眠 | Lookup且零Ensure/执行；410不唤醒 | Go HTTP/WS/gRPC 定向回归通过 |
| running但端口/token不可用 | 保持未就绪/恢复语义，无未知500 | Go HTTP/WS/gRPC 定向回归通过 |
| placement在查询后改变 | gRPC/panel/token保持同generation，无跨节点混用 | Go HTTP/WS/gRPC 定向回归通过 |
| HTTP/WS客户端Cookie/Bearer/query token | 上游不出现用户凭据 | Go HTTP/WS/gRPC 定向回归通过 |
| 重复/伪造session、controller、Unicode | 唯一可信session；controller最后值完整编码 | Go HTTP/WS/gRPC 定向回归通过 |
| tab/manual未知操作 | 404且无上游、自愈调用 | Go HTTP/WS/gRPC 定向回归通过 |
| JSON业务403与纯文本token403 | 前者原样，后者仅自愈重试一次 | Go HTTP/WS/gRPC 定向回归通过 |
| dormant tabs、非tabs操作、自愈失败/超时 | 按设计矩阵区分410/503/原响应 | Go HTTP/WS/gRPC 定向回归通过 |
| WS真实文本/二进制双向消息 | 内容一致，双方断开都退出，无goroutine滞留 | Go HTTP/WS/gRPC 定向回归通过 |
| WS自愈超时与最终失败 | 客户端实收1013/1011，非笼统1006 | Go HTTP/WS/gRPC 定向回归通过 |
| HTTP响应与首页配置 | no-store、content-type/body/status保持；首页对象/reset及长度一致 | Go HTTP/WS/gRPC 定向回归通过 |
| wake与内部边界 | wake仍Python；公网internal404，内部service-key校验 | Go HTTP/WS/gRPC 定向回归通过 |
| Python自愈后台任务 | 等待超时仍继续，最终失败可回收，不丢任务异常 | Go HTTP/WS/gRPC 定向回归通过 |
| Web/SDK/扩展/PA | 既有URL、controller和重连状态可消费，无协议改动 | Go HTTP/WS/gRPC 定向回归通过 |
| Go与Python定向检查、编译 | 最终提交通过，命令和结果写入PR | Go HTTP/WS/gRPC 定向回归通过 |
| 独立真实BSS/浏览器 | health不唤醒、开tab、画面、双controller、token轮换恢复 | 真实 BSS 已通过正常/停止健康、开关 tab、画面及双 controller；token 轮换/1013 使用真实 HTTP/WS fixture，未做真实 Python warmup 联调 |

不做整体容量压测或部署；本期不宣称CPU、首响或并发容量已获得某一比例改善。

## 本次验证（2026-10-27）

- `go test ./ba/internal/server ./ba/internal/sandboxcluster ./ba/internal/runner/serverapi -count=1 -timeout=90s`：三个包全部通过（23.3s/1.2s/4.1s）。
- `go test -race ./ba/internal/server ./ba/internal/sandboxcluster ./ba/internal/runner/serverapi -run 'TestBrowser|TestPortProxyBSS|TestDevelopmentRouteOwnershipMatrix|TestNginx' -count=1 -timeout=90s`：通过；最终调整 placement fixture 后再次 `-race -run TestBrowser` 通过。
- `go build -o /tmp/ba-browser-migration ./ba/cmd/ba`、`make -C ba routes`：通过。第二份 route maps 无语义变化，重新生成后无 diff。
- 独立本工作区 `.venv` 执行 `uv run pytest -q -n 0 --timeout=30 tests/test_session_browser.py tests/test_cluster_nginx_config.py tests/test_server_frontend.py -k 'not create_app_resolves_default_paths_from_repo_root'`：92 passed、18 skipped、1 deselected。跳过项为现有 Docker/环境条件；仓库根目录写入例外不属本改动，未执行。模块 `session_browser.__file__` 已确认在本 browser worktree。
- 本次修改 Python 文件 `uv run ruff check ...`、`git diff --check`：通过。
- `pnpm@10.33.0 --dir web --filter @agent/web exec vitest run tests/browser-probe.test.ts src/components/browser/BrowserMirror.test.ts`：7 passed。
- `pnpm@10.33.0 --dir web --filter @blade-hq/agent-client exec vitest run tests/connectors.test.ts`：5 passed。
- `pnpm@10.33.0 --dir web --filter @agent/personal-agent exec tsx --test tests/browser.test.ts tests/browser-request.test.ts`：14 passed，覆盖实际 HTTP/WS、controller、登录代理、过期授权、休眠和预览恢复消费。

## 真实隔离 BSS 证据与边界

BSS 代码 `7fb3f3e`，真实 Driver/Lifecycle.Lookup/File/webpanel，无 reaper；隔离 native arm64 镜像 `blade-sandbox:enterprise-dev-arm64`，唯一容器 `ba-go-migration-261027`，端点仅随机 loopback。测试程序 `session_browser_live_test.go` 为 integration tag，显式提供 `BA_BROWSER_LIVE_INFO` 才运行；不会创建/启停沙盒。它经过真实 Go ownership/auth handler → BSS → 注入的 Linux arm64 browserd → Chromium，而非直连 BSS 冒充入口验收。

- 正常模式真实开 tab/列 tab/关闭 tab、双 controller 先停 a 仍 active 再停 b inactive、客户端带 Origin 与伪造 session 时 Go WS 收到 10,246 字节真实二进制画面，未调用 Python。
- `BA_BROWSER_LIVE_INFO=/tmp/ba-go-migration-live-261027/info.json go test -tags=integration ./ba/internal/server -run '^TestBrowserLiveBSS$' -v -count=1 -timeout=60s` 通过。恢复后再次通过。
- 协调后仅停止唯一隔离测试容器，`BA_BROWSER_LIVE_DORMANT=1` 同命令通过：连续两次 Go health?ensure=1 返回 410，检查 Docker 仍 stopped；随后 EXIT trap 恢复容器和 browserd，未删除任何资源。
- 正常 10 次带身份健康请求共 162–168ms（包括 auth/DB/HTTP；非容量基准）。每次执行 Lookup + File.ReadFile，gRPC fixture 证明 2 请求对应各 2 次 RPC。旧 Python 按 container_id 缓存 token；本次先保留无缓存读取，避免独立失效状态，当前测量无明显延迟瓶颈，但不能据此宣称高并发成本没有回退。
- token 拒绝后重新 resolve/读 token、真实 Close1013/1011、自愈继续执行等分别由 Go 真 HTTP/WS fixture 与 Python shield 测试覆盖；未在真实环境启动完整 Python warmup/资源发布链，也未真实轮换 token。未进行跨真实节点迁移或容量压测。
- 首页来源中断超过 24h 后自定义首页会 reset，采用既有 Go 公共配置策略；旧 Python 无限期保留。这是明确接受的降级差异。

## collection 遗漏修复

PR4 手动全 CI 暴露本 PR 漏删 `tests/test_session_ws_proxy.py`：它只消费已退休的 Python `pump_bidirectional`，导致默认 collection 导入失败。删除该退休 transport 专属测试，不恢复生产代理；原文本/二进制、客户端断连由 Go WS 测试覆盖，补齐上游关闭和路由取消时两个转发方向均退出的 Go 真 WS 回归。保留手机 `safe_close_websocket` 和浏览器 `ProbeError`。

修复后：`uv run pytest --collect-only -q` 成功收集 6373 项；`uv run python scripts/compact_test_durations.py --check` 和 `uv run python scripts/check_test_shards.py` 通过（6 分片并集与默认 collection 一致，无重复，另 1 串行例外）；`uv run pytest -q -n 0 --timeout=30 tests/test_session_browser.py tests/test_mobiled_injection.py` 46 passed；`go test -race ./ba/internal/server -run TestBrowser -count=1 -timeout=60s` 通过。对所有 Python caller 搜索，未再发现 `pump_bidirectional` / `_closed_error` 引用。
