# 实施计划

- [x] 1. server 浏览器通道
  - **文件**: `server/src/blade_agent/server/browser/{__init__,manager,routes}.py`、`app.py`（注册）、`api_key_middleware.py` 或 `api_keys.py`（抽共享鉴权 helper）、`tests/test_browser_channel.py`
  - **做什么**: BrowserChannelManager（连接表/绑定表/Future 表、at-most-once、迟到回包丢弃、unbind 取消 in-flight）、WebSocket `/api/browser/ws`（auth 状态机，v1/v2 key 都支持）、REST `/api/browser/command` + `/api/browser/status`、错误码语义
  - **完成标准**: pytest 覆盖绑定/冲突/超时/断连/迟到回包/多 client 路由/auth 状态机，`uv run pytest tests/test_browser_channel.py` 全绿，ruff 通过
  - **关联决策**: D-01, D-03, D-04

- [x] 2. 浏览器插件入仓改造
  - **文件**: `browser-extension/`（manifest.json、background.js、accessibility-tree.js、visual-indicator.js、popup.html、popup.js）
  - **做什么**: 从 /Users/yangliu35/daily/pi-browser-agent/extension/ 复制并改造：通信层从 HTTP 轮询改为原生 WebSocket（auth 首条消息、心跳、指数退避重连、alarms 断线唤醒）、协议字段映射层（open/read/ref/tab_id）、popup 配置界面（server 地址 + API key + 会话指派 + 解绑）、停止按钮发 unbind、绑定状态 chrome.storage.session
  - **完成标准**: 插件可被 Chrome 以「加载已解压的扩展程序」加载且无报错；popup 可配置连接；代码与 design.md 消息协议一致
  - **关联决策**: D-01, D-04, D-07

- [x] 3. blade browser CLI 命令组
  - **文件**: `cli/internal/cmd/browser.go`、`cli/internal/cmd/browser_test.go`
  - **做什么**: 10 个子命令（open/navigate/screenshot/read/click/type/key/scroll/wait/status），调 REST `/api/browser/command`，screenshot base64 解码落盘输出路径，错误码 → 退出码映射，引导性错误文案（面向智能体）
  - **完成标准**: `cd cli && make test` 全绿，`make build` 成功
  - **关联决策**: D-02, D-05, D-06

- [x] 4. 分发链路 + 内置技能
  - **文件**: `server/.../browser/routes.py`（extension.zip 端点）、`web/apps/web/src/components/settings/SettingsDialog.tsx`（高级区下载入口 + 安装指引）、`cicd/Dockerfile.release` + `cicd/Dockerfile.release.dockerignore`、`core/builtin_skills/builtin/browser-control/SKILL.md`、`core/builtin_skills/builtin/blade-cli/SKILL.md`（命令矩阵补行）
  - **完成标准**: 本地 GET /api/browser/extension.zip 返回合法 zip；`cd web && pnpm typecheck && pnpm lint` 通过；SKILL.md 含命令矩阵与错误处理指引
  - **关联决策**: D-08

- [x] 5. 端到端验证
  - **做什么**: 本地起 server，Chrome 加载插件，配置 API key 连接，会话内跑 `blade browser open/read/screenshot/click/status` 全链路；验证设置页下载 zip
  - **完成标准**: 全链路通；问题修复后重验
