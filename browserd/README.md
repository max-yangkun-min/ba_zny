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

与 `builtin/clis/blade-cli/dist/blade` 同机制：产物进后端镜像，沙盒创建时由后端注入并启动。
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
| `BROWSERD_RECORD_ROOT` | `/root` | 录屏输出必须落在这个目录内（沙盒内用户的持久卷 = 租户边界） |
| `BROWSERD_RECORD_TMP` | `/tmp/blade-browserd-record` | 录屏中间帧目录（容器可写层）；启动时只清扫本组件建的 `rec-*` 子目录 |
| `BROWSERD_RECORD_MAX` | `10m` | 单次录制时长上限，到点自动封盘 |
| `BROWSERD_RECORD_IDLE` | `60s` | 连续无新帧此时长后自动封盘 |

## 登录态持久化（WP4）

- 拉起 Chrome 前 `prepareProfile()`（profile.go）整备目录：TTL 超龄整目录清除重建
  （目录内 `.blade-profile-stamp` 记首次创建时刻）+ 清残留 Singleton 锁；
- 持久目录不可用或用它启动即崩 → 自动回退临时目录，浏览器保持可用，
  `/health` 的 `profile_warning` 字段回显粘性警告（`profile` 字段=实际在用目录）；
- 安全：profile 含各站 cookie（等价代登录态），按用户持久卷天然隔离，
  随用户 HOME 卷生命周期回收；TTL 是从登录起算的硬上限。

## Blade Agent 登录态注入（browser.go 的 syncBrowserAuth）

后端把当前用户的 PAT 写进 `/root/.blade/browser-auth.json`，browserd 负责把它放进
**API origin 专属的 localStorage**，让 SDK 授权页能自动完成授权、不必让用户手动登录。

两条容易踩的约束：

- **写入用 `Runtime.evaluate`，不用 `DOMStorage.setDOMStorageItem`。** 后者按 storageId
  找已注册的 frame，而 frame 只有在同一条连接上 `DOMStorage.enable` 之后才注册进来，
  否则一律回 `Frame not found for the given storage id`——**目标 origin 的标签开着也照样
  失败**，线上就是这么静默不工作了一整个版本。
- **没有标签时会自己开一个引导标签**（`${origin}/api/version`，写完立刻关掉）。沙盒里
  唯一会打开 API origin 的就是 SDK 授权页本身，而它一加载就读 localStorage、读到空立刻
  跳手动登录（实测 19ms），等标签出现再写永远来不及。因此这条路径对目标 origin 有两个
  要求：**从沙盒容器内可达**，且**响应会 commit 成同 origin 的文档**（被 302 到别的 host
  就写不成，代码会检查 `location.origin` 后放弃）。引导标签归属保留会话
  `__blade-browserd-bootstrap__`，好让那些"挑无主标签下手"的逻辑（收养弹窗、标签上限、
  chrome-cli 找新标签）都跳过它。

写进去的 token 会被消费方删掉——授权页在自动授权失败或拿到 401 时会 `removeItem`。所以
同步侧不是"成功即永久跳过"，而是过了刷新间隔重写一次。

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
POST   /record/start?session=  开始录屏 {"path": "<绝对路径>", "target": "<tab id>"}
POST   /record/stop?session=   结束录屏 → {path, bytes, duration_ms, frames, stop_reason}
GET    /record?session=        录屏状态
POST   /manual-control/start?session=&controller=   标记会话进入人工驾驶状态，体面收尾该会话的录屏
POST   /manual-control/stop?session=&controller=    标记会话结束人工驾驶状态（controller 标识发起方，同一会话多客户端各自独立计数，全退出才真正解除）
GET    /manual-control/status?session=  查询会话是否处于人工驾驶（无标签可查时用，如 chrome new）
/cdp/*                         DevTools(F12) 反向代理
```

`/stream` 带 `session` 时：target 缺省取该会话第一个 tab（一个没有则自动新建并
归属该会话）；活跃标签跟随、windowOpen 新页收养也都只在会话内生效。

`/stream` 协议（见 screencast.go 头注释）：下行二进制帧
`[w:u16][h:u16][seq:u16][jpeg]` + JSON 控制消息（level/error/copied/newtab/pong）；
上行 JSON：`ack` / `input`(mouse/key/wheel/select/paste/copy) / `nav` / `refresh` /
`emulate` / `quality` / `ping`。

## 录屏（record.go）

沙盒内的智能体经 `chrome record start/stop` 显式启停，产出 mp4 供用户回看，用来验证
"测试通过"这个结论。三条要点：

- **录的是浏览器当前显示的那个标签**。Chrome 不渲染后台标签，对后台标签
  `startScreencast` 一帧都不出，所以"录哪个标签"不是一个需要决策的问题——录制跟着
  `frontSnapshot()`（browserd 里"谁在前台"的唯一记录）走。chrome-cli 每个动词都会把
  它操作的标签前置，录制自然跟过去。**固有限制**：同一容器里多个会话同时录屏会互相
  抢前台，这是屏幕录制的物理限制，不打算绕。
- **独立 CDP 连接、独立 screencast**。录制不能依赖观看端
  （`/stream` 的 screencast 只在前端连上时才启动，用户很可能全程没打开面板），
  录制参数也必须与观看端的自适应画质阶梯解耦。两路 screencast 是 CDP session 级的，
  参数互不干扰；镜像连接只在现有心跳中附带本会话的录屏状态，供前端显示。
- **省体积靠空闲间隙截断，不牺牲文字可读性**。CDP screencast 是变化驱动的，页面不动就不
  产帧；编码时按帧的实际到达间隔给时长并钳到 0.5s 上限，等页面加载的那些秒被折叠掉。
  JPEG 最长边采到 2560，成品按首帧比例缩到最长边 1280，绝不补黑边或裁剪；为了满足
  yuv420p，输出边长最多向下调整一个像素。JPEG 质量 85、H.264 CRF 22。比例意外变化时
  在异常帧写入前自动封盘。

不提供崩溃恢复：进程被 SIGKILL 时那次录制的帧留在 `/tmp`，新进程启动时直接清掉
（没人会去手工拼一堆 jpg，真实动作就是重录）。SIGTERM/SIGINT 会先封盘再退出——但
**沙盒容器被销毁时收不到**：browserd 是后端用 `(nohup ... &)` 起的分离进程、不是容器的
PID 1，`docker stop` 只信号 PID 1，强制删除更是直接 SIGKILL。容器销毁时不产出 mp4。

## 与 LLM 操作通道的契约

- Chrome 生命周期唯 browserd 管（附着优先/拉起兜底/空闲回收/OOM 牺牲顺序）；
  LLM 侧用 `connect_over_cdp` 附着 9222，不要自己 launch 私有实例（用户看不见）；
- 不要对共享 tab `setViewportSize`（会踩镜像视口；有自愈但会闪一下）；
- 批量截图走一次性私有实例，别打扰共享 Chrome。
