# chrome-cli — 沙盒浏览器自动化 CLI（LLM 的手）

单文件 Python 脚本 `chrome`，注入沙盒 `/usr/local/bin/chrome`（与 browserd 同开关
同时机，见 `_docker_browserd.py`）。LLM 在 bash 里用它驱动 browserd 管理的共享
Chrome——与「电脑」面板镜像同一台，每步操作用户实时可见。

动词语义移植自 Roam(ttmux) `cli/chrome-cli/driver.mjs`（209 行 node 版）；驱动引擎
换成**沙盒预装的 Python Playwright**（M0 实测 `connect_over_cdp` 全通）——零新依赖、
零网络、无构建步骤，砍掉了 node 版的 playwright-core 打包/内网 npm 问题。

## 与 browserd 的生命周期契约

- Chrome 唯 browserd 拥有：本 CLI 连不上时请求 `browserd /health?ensure=1` 预热，
  自己**绝不拉起**（多处拉起会互踢）；预热仍失败=功能未开启，报错引导；
- `screenshot --fresh` 例外：一次性私有实例批量截图，不碰共享 Chrome；
- 断开连接（`browser.close()`）不影响共享 Chrome 存活。

## 性能：daemon 常驻

Python Playwright 冷启动 ~0.5s（内部拉自带 node driver，实测于沙盒镜像 v0.0.19），
高频测试循环（点击→修代码→回来再测，一个任务几十上百条命令）付不起每条都冷启动。
所以 `chrome` 是瘦客户端：首条命令自动拉起 `chrome _daemon` 常驻进程（unix socket
`/tmp/blade-chrome-cli.sock`）握住 playwright+CDP 连接，后续命令 ~50ms 级转发。

- **空闲自杀**：默认 5 分钟（`BLADE_CHROME_DAEMON_IDLE`）无命令即退出。刚好盖住
  「修复 30-60s 再回来测试」的间隙（循环内全程热路径）；又不能太长——daemon 握着
  CDP 连接时 browserd 的「空闲即杀 Chrome」不会触发，自杀释放连接后回收才接着走；
- **自愈**：daemon 不在（首次/自杀/被 OOM）→ 客户端自动重拉；Chrome 被回收/重启
  → daemon 下条命令检测断连自动重连（必要时先经 browserd 预热）；
- 相对路径（截图文件）按客户端 cwd 解析（daemon 逐请求 chdir，串行执行安全）。

## 会话隔离

Chrome 按用户一台（登录态跨会话共享），标签页按会话分组（归属表在 browserd，
见其 sessions.go）。本 CLI 读取后端随每条 bash 命令注入的 `BLADE_SESSION_ID`：

- `tabs` / `--tab 序号` / `--url 匹配` / 默认 tab 都只在本会话的 tab 里寻址；
- `new` 建 page 后向 browserd 注册归属（顺带执行每会话标签上限，默认 10）；
- 本会话页面弹出的新窗口（target=_blank 等）按 opener 自动收养进本会话；
- daemon 按会话一个（socket 带会话号），并发会话互不阻塞；
- 无 `BLADE_SESSION_ID`（用户手敲终端）退化为全量视图，方便调试。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `BLADE_CHROME_CDP` | `http://127.0.0.1:9222` | 共享 Chrome 的 CDP 地址 |
| `BLADE_BROWSERD` | `http://127.0.0.1:9223` | browserd 地址（预热/tab 归属） |
| `BLADE_SESSION_ID` | 后端注入 | 会话号（tab 归属与 daemon 隔离维度） |
| `CHROME_BIN` | 自动探测 | `--fresh` 私有实例的 Chrome 路径 |

## 输入语义

- `chrome fill <选择器> <文本>` 会先聚焦并清空目标，再输入新文本；
- `chrome type <选择器> <文本>` 会先聚焦，从当前光标位置追加文本；
- 两个命令都支持 `input`、`textarea` 和 `contenteditable` 的 `div` / `span`。
  `contenteditable` 使用键盘清空和逐字输入，不依赖表单元素的 `value`；
- 原生 `date`、`month`、`week`、`time`、`datetime-local` 仍按完整值填写，
  不使用会导致分段错位的逐字键入。

用法见 `chrome help`；LLM 侧使用规范见内置 skill `browser`。
