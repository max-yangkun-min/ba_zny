# blade-browserd — 沙盒内浏览器镜像服务

把沙盒里 headless Chrome 的画面实时投到 Blade 前端「电脑」面板，并把用户的
鼠标/键盘输入注入回页面。LLM（经 CDP `127.0.0.1:9222` 附着）的每一步浏览器
操作，用户都能实时围观、随时接管。

镜像管线移植自 Roam(ttmux) `backend/browser`（信用背压、自适应码率、视口自愈、
输入映射），**改动前必读** ttmux `docs/development/browser-mirror.md` 的不变量
清单——那里每一条都是真实返工换来的。

## 构建与分发

```bash
make build-all     # CGO_ENABLED=0 Linux 静态二进制 → dist/blade-browserd
```

与 `cli/dist/blade` 同机制：产物进后端镜像，沙盒创建时由后端注入并启动。
不占沙盒端口池、不映射宿主端口——仅容器网络内可达，鉴权由后端代理负责。

## 配置（环境变量，均有默认值）

| 变量 | 默认 | 说明 |
|---|---|---|
| `BROWSERD_ADDR` | `:9223` | HTTP/WS 监听地址 |
| `BLADE_CHROME_CDP` | `http://127.0.0.1:9222` | Chrome 调试地址（附着优先，没有则拉起） |
| `CHROME_BIN` | 自动探测 | 优先沙盒预装 Playwright 的 headless_shell |
| `BROWSERD_PROFILE` | `/tmp/blade-chrome` | user-data-dir。登录态持久化开启时后端注入 `/root/.blade/browser-profile`（持久沙盒的 /root 挂用户持久卷，跨会话保留） |
| `BROWSERD_PROFILE_TTL` | `168h` | profile 有效期，从**首次创建**起算（登录态第二天在、明年不在），超龄整目录清除重建；`0` = 永不过期（不推荐） |
| `BROWSERD_WINDOW` | `1280,800` | 初始窗口尺寸 |
| `BROWSERD_SCALE` | `1` | 渲染密度（dpr）；高清档由前端 emulate 消息按需覆盖 |
| `BROWSERD_IDLE_TIMEOUT` | `10m` | 无观看端且无 CDP 客户端持续此时长后回收 Chrome；`0` 关闭 |
| `BROWSERD_MAX_TABS` | `10` | **每会话**标签上限（超限自动关该会话最久未用的） |
| `BROWSERD_MAX_TABS_TOTAL` | `30` | 全局标签兜底上限（优先关无主 tab，再关全局最久未用的）；`0` 不限 |
| `BROWSERD_TAB_SESSIONS_FILE` | `/tmp/blade-browserd-tab-sessions.json` | tab↔会话归属表落盘路径（browserd 重启恢复用） |

## 登录态持久化（WP4）

- 拉起 Chrome 前 `prepareProfile()`（profile.go）整备目录：TTL 超龄整目录清除重建
  （目录内 `.blade-profile-stamp` 记首次创建时刻）+ 清残留 Singleton 锁；
- 持久目录不可用或用它启动即崩 → 自动回退临时目录，浏览器保持可用，
  `/health` 的 `profile_warning` 字段回显粘性警告（`profile` 字段=实际在用目录）；
- 安全：profile 含各站 cookie（等价代登录态），按用户持久卷天然隔离，
  随用户 HOME 卷生命周期回收；TTL 是从登录起算的硬上限。

## 接口

REST 响应统一 `{"data": ...}` / `{"error": {"message": ...}}`。

标签页按会话分组（sessions.go）：Chrome 按用户一台（登录态共享），tab 记归属
会话，带 `?session=` 的请求只看到/只操作该会话的 tab，跨会话操作返回 403。
无 `?session=` 保持全量视图（调试/兼容）。

```
GET    /health?ensure=1        存活状态（ensure=1 顺带预热 Chrome）
GET    /tabs?session=          列标签页（带 session 只列该会话的；不带列全部并附归属字段）
POST   /tabs?session=          新建 {"url": "..."}，登记归属，响应带新 tab id
POST   /tabs/{id}/claim?session=   把已存在 tab 登记给会话（chrome CLI 自建 page 后注册）
DELETE /tabs/{id}?session=     关闭（tab 操作均可带 session 做归属守卫）
POST   /tabs/{id}/activate|reload|back|forward|navigate
GET    /stream?target=&session=&control=1&auto=1   镜像 WebSocket
/cdp/*                         DevTools(F12) 反向代理
```

`/stream` 带 `session` 时：target 缺省取该会话第一个 tab（一个没有则自动新建并
归属该会话）；活跃标签跟随、windowOpen 新页收养也都只在会话内生效。

`/stream` 协议（见 screencast.go 头注释）：下行二进制帧
`[w:u16][h:u16][seq:u16][jpeg]` + JSON 控制消息（level/error/copied/newtab/pong）；
上行 JSON：`ack` / `input`(mouse/key/wheel/select/paste/copy) / `nav` / `refresh` /
`emulate` / `quality` / `ping`。

## 与 LLM 操作通道的契约

- Chrome 生命周期唯 browserd 管（附着优先/拉起兜底/空闲回收/OOM 牺牲顺序）；
  LLM 侧用 `connect_over_cdp` 附着 9222，不要自己 launch 私有实例（用户看不见）；
- 不要对共享 tab `setViewportSize`（会踩镜像视口；有自愈但会闪一下）；
- 批量截图走一次性私有实例，别打扰共享 Chrome。
