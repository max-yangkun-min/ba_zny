# R16：入口路由所有权与拓扑对照

关联：#3256；Related to #3240。

## 设计与消费者核查

复用 `ba/internal/server/server.go` 中现有 route 表、queryFallback、method map
与生成器，不新建网关或另一个生产 registry。现有 Go `server_test.go` 已覆盖
搜索/turn-index/方法与历史定位，现有 Python `test_cluster_nginx_config.py` 已
核查正式、cluster、mess 模板及启动链；在这些入口补同一份请求样本。

实际消费者包括正式 runtime nginx、开发 `start_server.sh`、cluster/mess 的
nginx 与直接 uvicorn compose。Python `sessions.py` 的 messages/turns/history
声明服务后两者，不是无消费者重复声明；本项不删。`GET /api/version` 在 Python
公开提供，q 搜索与 turn-index 仍留 Python。WebSocket 继续走既有 upstream。

核查发现 Go dev fallback 只阻断 `/api/internal`，遗漏 `/internal`；它可能继续
落入 SPA route，且未来 fallback 也可能透出内部端点。本项在公开 dispatch 的
handler/fallback 之前统一阻断这两个完整段。正式模板和 legacy 模板补无尾斜杠
的精确 block，legacy 补 `/internal/` block。只加强公开入口的既定 404 边界，
不改受保护内部 listener、认证、handler 错误形态或部署 callback。

## 验证设计

- 同一份 29 条样本对照 dev、runtime、cluster/mess ownership；覆盖 version、
  普通 session GET/write、q 的空/编码/重复形态、turns locate、turn-index、
  Socket.IO polling/Upgrade、内部根与子路径、未匹配 API 和相似路径名。
- Go 测试通过真实 router 与 loopback fake Python，已接管 handler 只替换为
  owner marker；保证请求确实 dispatch/forward/block，且 Upgrade 头不丢失。
- Python 测试复用已有 location block 提取器，读取真实模板、生成 location 与
  method/query map；使用 nginx 的 exact、最长 prefix、^~、regex 优先级静态
  选择。生成产物与 Go 表字节级一致另由 Go parity 测试保护。
- 保留现有公开 version/auth 回归与 legacy direct-worker consumer 检查。
- 明确记录 nginx 对重复/编码 q 保守回落的已知差异，开发保持 Starlette 的
  最后值/trim 语义；不宣称它们有完全相同的 backend owner。

## 非目标

不迁全量历史 API、不删除 legacy 拓扑、不新建通用网关、不改活跃 CLAUDE
共同编辑区域、不改 R17 配套部署 callback、不更改线上机器/配置或进行部署。
静态配置解析不是 nginx 实际启动验证，marker dispatch 也不是真实 WebSocket
握手验收；这些限制在验证记录中保留。

## 验证结果

- 完整 `go test ./internal/server -count=1`：通过，29.516 秒。使用仓库外
  `/tmp/r16-go.mod` 替换到已核验的 private OAuth v0.4.22 源码，GOWORK=off，
  GOPROXY=off；仓库 go.mod/go.sum 未变。
- `ba routes --nginx` 与 `--nginx-map` 输出逐字节 `cmp` 两份已提交 include：通过，
  没有配置生成漂移。
- Python 配置与 auth bridge 回归：61 passed、18 skipped（默认未运行 process
  与 e2e）。其中共享 ownership matrix 29 passed；公开 version 未登录仍 200。
- `ruff check` 与 `git diff --check`：通过；Go 文件经 gofmt。
- 配置 mutation：移除 `/internal`、`/internal/` 或 `/api/internal` 精确 block，
  相应 ownership 断言会失败；证明不会因 fixture 自洽而漏掉安全守卫。
- 额外 `--run-process` 回归出现 6 failed、72 passed、1 skipped；同一六项在
  干净 6d6c02a 基线也全部失败（6 failed、40 deselected）。失败是现有
  start_server 信号返回码与 entrypoint fake 进程超时，本项不改这些脚本或用例。
  初次使用新 Go build cache 的并发编译也被内存限制杀掉；复用已有 cache 的
  完整 server 测试已通过，上述失败不隐瞒也不扩本项范围。
- 正常 commit hook 未绕过；父任务要求停止额外全量/native 编译后，本项保留
  patch 交给父任务统一正常 hook 验证与提交，不自行 bypass。
