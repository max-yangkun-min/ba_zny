# 浏览器预览生命周期与休眠唤醒问题分析

## 结论

“浏览器已休眠”表示承载 browserd 的持久化沙盒容器已被宿主侧 orphan reaper 停止。排查共确认了三个连续问题：恢复接口可能假成功；浏览器会缓存恢复前的 410；Chrome 重启后会留下无会话归属的前台导航页，而会话自己的旧标签虽然已解冻，却仍在后台且不产生 screencast 帧。

ready-cache 不是本次 beta.75 事故的主因：缓存默认 10 分钟，reaper 默认在 30 分钟无心跳后停止容器；到达回收条件时缓存早已过期，而且 `/stream`、`/tabs` 的自动自愈本来就在使用 `force=True`。`force=True` 只能作为防御性保证，不能替代恢复结果验收。

本次修复依次闭环这三层问题：显式重连复用强制自愈并验收 browserd 健康状态；实时状态响应统一禁止缓存；Chrome 启动只创建可被首个 session 认领的中性占位页，镜像在启动 screencast 前先解冻并激活目标标签，首帧超时则明确失败。前端只有收到真实恢复成功后才重新建立 WS，同时展示处理中和失败原因。

## 用户现象

页面显示：

> 浏览器已休眠
> 长时间未使用的浏览器已自动关闭。
> 智能体再次使用后，可以重新连接。

点击“重新连接”后，浏览器控制台出现：

```text
WebSocket connection to .../api/sessions/{session_id}/browser/stream?... failed
server responded with status 410
WebSocket is closed before the connection is established
```

410 发生在 WebSocket 握手建立之前，因此不是普通的 WS 网络抖动，也不是 browserd 已经接受连接后主动断开。

## 生命周期分层

项目中有两层独立的回收机制：

| 层级 | 负责对象 | 默认行为 | 典型表现 |
| --- | --- | --- | --- |
| browserd 内部 | Chrome 进程 | 约 10 分钟无使用时关闭 Chrome | Docker 容器和 browserd 仍在，通常不会产生 410 |
| 宿主侧 sandbox reaper | 持久化 Docker 沙盒容器 | 默认约 1800 秒无沙盒心跳后 `container.stop()` | 容器、browserd、Chrome 一起停止；端点解析返回 410 |

宿主侧 reaper 只停止持久化容器，保留容器和持久化卷；临时沙盒则可能直接删除。相关实现：

- `host/src/blade_agent/host/sandbox/_docker_reaper.py::_reap_containers`
- `host/src/blade_agent/host/sandbox/docker.py::SandboxConfig.session_cleanup_timeout_sec`
- `server/src/blade_agent/server/app.py::_run_sandbox_orphan_reaper`

因此，“浏览器已休眠”在 410 场景下更准确的含义是“承载浏览器的持久化沙盒容器已停止”，而不是单个 Chrome 标签页被关闭。

## 失败时序

```text
宿主侧 orphan reaper 停止持久化容器
  ↓
WS /stream 或 GET /tabs 收到 410，触发强制自愈
  ↓
容器启动或后续 browserd 准备失败
  ↓
自动恢复返回失败，/tabs 继续返回 410
  ↓
用户点击“重新连接”，/wake 再次调用 warmup
  ↓
同一恢复错误再次发生，但旧实现吞掉异常并返回 204
  ↓
前端立即重新连接 /browser/stream
  ↓
容器仍未恢复，继续得到 410
```

本地还复现了另一个版本边界：`v2608.0.4` 根本没有 `/browser/wake`，旧前端按钮只调用本地 `reconnectBrowser()`，因此容器一旦 stopped，点击多少次都只是重复建立必败的 WS。该问题已由后续版本新增的 `/wake` 解决，不是 beta.75 的同一缺陷。

## 侧边栏观看与沙盒心跳的缺口

浏览器侧栏打开时，browserd 会维护自己的 `viewers` 和 `lastBusy`，这能阻止 browserd 内部的 Chrome idle reaper 关闭 Chrome。

但是，侧栏的 WS ping / browserd 活跃状态不会自动刷新宿主侧沙盒的 `/tmp/.blade_last_active` 心跳。于是可能出现：

```text
侧栏仍显示浏览器
  ↓
browserd 认为有 viewer，不关闭 Chrome
  ↓
宿主侧沙盒心跳长期没有更新
  ↓
orphan reaper 仍认为 Docker 沙盒空闲
  ↓
整个持久化容器被 stop
  ↓
侧栏 WS 收到 410
```

这解释了为什么“侧边栏页面仍然开着”与“沙盒已经被停止”可以同时发生。

## 恢复链路修复

`server/src/blade_agent/server/routes/session_browser.py::wake_browser` 现在执行：

```text
统一强制自愈
  → 确认恢复任务完成
  → 重新解析真实 Docker 容器端点
  → 请求 browserd /health
  → 全部成功才返回 204
```

结果语义：

1. 恢复成功且 browserd 可达：204；
2. 恢复仍在后台进行：503，“浏览器正在恢复”；
3. 恢复明确失败：503，“浏览器未能恢复”；
4. warmup 返回但容器仍休眠或端点不存在：503；
5. browserd 端点存在但健康检查失败：503。

前端的休眠态和启动失败态两个“重新连接”入口都调用 `/browser/wake`：请求期间按钮不可重复点击；失败时保留当前状态并展示原因；只有 204 后才重建 WS。

回归测试：

- `tests/test_session_browser.py::test_wake_browser_heals_and_verifies_browserd`
- `tests/test_session_browser.py` 中恢复失败、超时、仍休眠及健康检查失败用例
- `tests/test_sandbox_warmup.py::test_warmup_force_bypasses_ready_cache`

验证结果：

```text
uv run pytest -q tests/test_session_browser.py tests/test_sandbox_warmup.py
44 passed
```

## 缓存 410 的补充排查

恢复链路修复上线后，现场仍出现 browserd 已恢复、界面却再次显示休眠。证据表明这是浏览器磁盘缓存中的旧 410，而不是服务端再次拒绝连接：

- 沙盒容器、browserd 和 Chromium 均在运行，容器内 `/health` 返回 200；
- 浏览器 WebSocket 已成功返回 101，最近 20 分钟内 `/browser/wake` 均返回 204；
- 同期服务端没有收到 `/browser/health` 请求，开发者工具却显示 410 `(disk cache)`；
- 后续 499 是前端主动取消已建立的连接，不是服务端拒绝。

休眠 410 来自 `session_browser.py` 的实时端点，但原响应没有禁缓存头；前端健康检查又使用默认 Fetch 缓存策略，因此缓存响应会再次触发休眠状态。修复后，browserd REST 代理的成功和失败响应都携带 `Cache-Control: no-store`，浏览器不得跨恢复周期复用旧状态。

## Chrome 重启后的标签恢复

清除缓存后仍有一种独立故障：镜像 WebSocket 已连接，但页面一直停在加载状态。现场 Chrome 中同时存在两个 Blade 导航页：Chrome 重启时新建的页面处于前台却没有会话归属；当前会话的旧页面仍是 `frozen + hidden`。镜像只能枚举后者，旧实现又只解除冻结而不前置目标，因此 Chromium 不会为后台页持续产生 screencast 帧。

根因链路如下：

1. Chrome 每次启动都会额外打开一个 Blade 导航页；
2. 持久化 profile 恢复旧标签后，形成新旧两个同名页面，新页面没有 session 归属；
3. 镜像只枚举当前 session 的标签，因此看不到真正处于前台的新页面；
4. 选择旧页面时只解除冻结，没有调用 Chrome activate 接口；
5. 后台页面不产生首帧，前端因 WebSocket 仍连接而永久等待。

最终实现不新增持久化的“每 session 活动标签”状态，而是收紧页面创建与镜像启动的既有职责：

1. Chrome 低层启动只创建带本轮唯一标记的 `about:blank` 占位页，并按精确 URL 记录其 target ID；
2. 首个没有标签的 session 原子认领该占位页，随后导航到 Blade 主页并登记归属；
3. 当前 session 已有标签时，关闭本轮启动遗留且未被使用的占位页；
4. 镜像连接选定标签后先解冻；没有录屏占用 Chrome 全局前台时再真正前置，录屏占用时返回临时状态并持续重试，避免被动观看打断录屏；
5. 8 秒内没有收到首帧时，向前端返回明确错误、释放 CDP，并停止无意义的自动重连。

## 当前非目标与后续建议

本次提交修复恢复链路的成功判定和用户反馈，不改变沙盒回收策略，也没有把浏览器 viewer 自动纳入宿主沙盒心跳。若真实环境的恢复失败来自宿主挂载、Docker daemon、磁盘或端口冲突，平台不能靠重复 warmup 消除该基础设施故障，但现在会停止假成功并给出可定位的 503；Server 日志保留具体异常栈。

后续如果要彻底避免“侧栏开着但整个沙盒被回收”，需要补充一条生命周期契约：浏览器镜像存在活跃 viewer 时，宿主侧沙盒应定期刷新心跳，或通过一个有上限、可降级的活跃租约让 reaper 跳过该容器。实现时应避免每秒执行 Docker IO，优先采用低频、去抖的心跳刷新，并覆盖以下验收场景：

1. 侧栏持续观看超过容器回收阈值时，容器不应被停止；
2. 侧栏关闭后，容器仍能在无其他活动时正常回收；
3. 容器已被停止时，点击“重新连接”必须真正启动原持久化容器；
4. warmup 失败时，前端不能把 204 当成成功，应保留可重试状态并展示真实失败原因；
5. 流式 WS 与 REST `/tabs` 首次探测必须对同一次唤醒产生一致结果。
