# blade-mobile-connector（Android App）

让一台内网里的 Android 手机主动连出来，变成**用户沙盒里的一台 adb 设备**。

移植自 `mobile_exp/blade-mobile-connector`，保留原型的界面与隧道实现，只改了
产品必需的地方（见下）。App 只有一个页面：连接。

## 它在整体链路里的位置

```
手机 App ──出站 WSS──> BA 的 /api/mobile/hub ──服务级 token──> 用户沙盒里的 blade-mobiled
                                                                     │
                                                              127.0.0.1:641x (adb)
```

手机侧不碰用户凭据，也不做任何服务端判断；它只负责拨通并保持隧道。

## 和原型的差异

| 项 | 原型 | 现在 | 为什么 |
| --- | --- | --- | --- |
| 隧道传输 | 裸 TCP 到 gateway `:7000` | WebSocket 到 `wss://<服务器>/api/mobile/hub` | 公网入口就是 BA 的 HTTPS，不再需要新开端口和 nginx stream 块 |
| 鉴权 | 全局共享密钥（编进 APK） | 一次性连接码换长期密钥 | 共享密钥一旦泄露就是所有人的；连接码 30 分钟、只能成功一次 |
| 设备身份 | `Build.MODEL` | `ro.serialno` | 原型按机型认设备，两台同型号手机会互相顶掉 |
| 配对方式 | 手填地址 + 密钥 | 「用连接码配对」按钮 | 用户从设置页拿 8 位码即可，不用理解服务器地址 |
| 局域网屏幕共享 Tab | 有（MediaProjection + WebRTC + 本地 HTTP） | **删除** | 云端沙盒到不了手机的内网地址，这条通道在云部署下永远不会成立；画面改由沙盒内的 scrcpy-server 生成 |

顺带的好处：去掉 `org.webrtc` 之后 APK 从约 60MB 降到 18MB。

## 界面

保留原型的「Blade Mobile Connector」设计：折叠的参数卡、一个主操作、实时日志、
底部链路脚注。参数卡仍然是自建/内网联调的入口，普通用户只需要点「用连接码配对」。

状态徽章与日志由三处状态共同决定，缺一条都会显示成假的健康：

- 服务进程是否活着（`TunnelService.isRunning`）
- 隧道 socket 是否真的连着（`mobile.Mobile.connected`）
- 手机自己的 adbd 端口是否可连（`mobile.Mobile.adbdError`）

最后一条单独显示：隧道连着但 adbd 没开时，每条 adb 命令都会失败，而界面看起来
一切正常。此时唯一的修法是开启无线调试，重试不会有用。

## 构建

```bash
./build.sh              # internal 渠道
./build.sh customerA    # 指定渠道
```

需要 `ANDROID_HOME`、`ANDROID_NDK_HOME`、`JAVA_HOME` 与 `gomobile`。
Go 侧用 gomobile 编成 AAR（`app/libs/tunnel.aar`），改了 `mobile/` 必须重新构建。

渠道在 `app/build.gradle.kts` 里定义：

```kotlin
"internal" to mapOf(
    "relay" to "http://192.168.120.159:8020",  // 后端 origin，App 自己补 /api/mobile/hub
    "secret" to "",                            // 留空：产品路径走连接码配对
    "lockFields" to "false",
)
```

## 已知边界

| 限制 | 影响 | 状态 |
| --- | --- | --- |
| App 无法自行开启 adbd 的 TCP 监听 | 首次仍需用户在开发者选项里开一次「无线调试」 | Android 平台限制；App 会检测并给出指引 |
| 隧道靠手机保持联网 | 手机断网即掉线 | 指数退避重连；不保证切换网络期间不断 |
| APK 约 18MB | 下载慢 | 已去掉 WebRTC；可再按 ABI 拆包 |
