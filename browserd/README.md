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

## 配置来源

环境变量与默认值从 [main.go](main.go)、[browser.go](browser.go)、[profile.go](profile.go)
和 [record.go](record.go) 查询。

## 登录态持久化的取舍

- 拉起 Chrome 前 `prepareProfile()`（profile.go）整备目录：TTL 超龄整目录清除重建
  （目录内 `.blade-profile-stamp` 记首次创建时刻）+ 清残留 Singleton 锁；
- 持久目录不可用或用它启动即崩 → 自动回退临时目录，浏览器保持可用，
  `/health` 的 `profile_warning` 字段回显粘性警告（`profile` 字段=实际在用目录）；
- 安全：profile 含各站 cookie（等价代登录态），按用户持久卷天然隔离，
  随用户 HOME 卷生命周期回收；TTL 是从 profile 首次创建起算的硬上限。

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

路由注册以 [main.go](main.go) 为准，镜像帧与控制消息协议以
[screencast.go](screencast.go) 的协议注释为准。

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
  产帧；编码时按帧的实际到达间隔给时长并限制空闲间隙，等页面加载的那些秒被折叠掉。
  输出保留首帧比例，避免补黑边或裁剪掩盖实际页面。具体编码参数、尺寸与封盘条件见
  [record.go](record.go)。

不提供崩溃恢复：进程被 SIGKILL 时那次录制的帧留在 `/tmp`，新进程启动时直接清掉
（没人会去手工拼一堆 jpg，真实动作就是重录）。SIGTERM/SIGINT 会先封盘再退出——但
**沙盒容器被销毁时收不到**：browserd 是后端用 `(nohup ... &)` 起的分离进程、不是容器的
PID 1，`docker stop` 只信号 PID 1，强制删除更是直接 SIGKILL。容器销毁时不产出 mp4。

## 与 LLM 操作通道的契约

- Chrome 生命周期唯 browserd 管（附着优先/拉起兜底/空闲回收/OOM 牺牲顺序）；
  LLM 侧用 `connect_over_cdp` 附着 9222，不要自己 launch 私有实例（用户看不见）；
- 不要对共享 tab `setViewportSize`（会踩镜像视口；有自愈但会闪一下）；
- 批量截图走一次性私有实例，别打扰共享 Chrome。

## 首次启动与取消（#4108）

冷文件读取与磁盘写入竞争可能让Chrome在旧等待耗尽后继续启动。就绪等待统一受
[browser.go](browser.go)的`chromeStartupBudget`约束，单次探活另有短截止；真实退出
与就绪超时分别处理。HTTP入口传入请求context，等待启动锁和CDP响应都能取消。
取消只结束该调用者等待，保留共享Chrome供其他请求使用；后续调用仍在同一启动锁内
补齐该进程的 profile 和初始标签页登记，再开放就绪快路径，避免遗留无主空白页。
已有监听端点暂时不响应时
等原端点，不创建竞争进程、不重放操作。BA浏览器HTTP代理与CLI预热预算为该等待
留出余量。画面stream先升级WebSocket再等待Chrome，握手期限不变，无新增页面状态。
