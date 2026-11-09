# 设计文档：remote-adb（手机操作代理）

> 现状：隧道是「手机主动连出的 smux」，沙盒侧 `hub` 把它发布成 adb 设备（依赖无线调试配对）。
> 本设计把操作面从「沙盒直连 adbd」改为「手机 App 代理执行」，命令形态保持 adb 一致，
> 画面独立推流。

## 1. 总体架构

```
沙盒容器                          隧道(smux over WSS)            手机 App
┌─────────────────────────┐       ┌──────────────┐       ┌──────────────────────┐
│ remote-adb CLI          │       │              │       │ 命令分发器            │
│  (命令行形态=adb)        │──────▶│  操作意图     │──────▶│  ├─ 真 adb (libadb)   │
│  → mobiled /exec 端点   │       │  (JSON RPC)  │       │  └─ Shizuku (shell)   │
│                         │       │              │       │ 执行 → 结果回传        │
│                         │       └──────────────┘       │                      │
│ 画面渲染(WebRTC/WS) ◀───│◀──────┼  H.264 独立流 │◀──────│  抓屏编码(独立通道)   │
└─────────────────────────┘       └──────────────┘       └──────────────────────┘
```

- **命令面**：复用现有 smux 隧道，`remote-adb` 命令 → mobiled `/exec` 端点 → 反向开流 → 手机 App。
- **图像面**：手机 App 抓屏编码，独立通道（不复用命令流），推送到沙盒渲染管线。

## 2. 命令通道协议（操作意图 RPC）

手机 App 是 smux `Client`，沙盒是 `Server`，沙盒通过 `OpenStream()` 主动推命令流。
现有 `hub` 的 smux 已具备双向能力，命令流复用同一会话（用帧头区分命令流与 adbd 流）。

### 2.1 帧格式

每一条命令是一个 JSON 请求 / 响应，走一条 smux 流（一条命令 = 一条流，串行请求/响应）：

```
请求:  {"op":"install","serial":"<ro.serialno>","args":{"apk_path":[...],"flags":[...]}}
响应:  {"ok":true,"stdout":"...","stderr":"...","exit_code":0}
      {"ok":false,"error":"not_supported","reason":"Shizuku 无法等价实现 reverse"}
```

二进制数据（push/pull 的文件内容）不塞 JSON，用流内后续的分帧字节承载（见 2.2）。

### 2.2 操作映射表（第一版）

| op | adb 子命令 | 真 adb 通道 | Shizuku 通道 | 不支持时 |
|---|---|---|---|---|
| `list_devices` | `devices` | — | — | — |
| `version` | `version` | — | — | — |
| `install` | `install [-r] <apk>` | `adb install` | `pm install`（shell uid） | 报 not_supported |
| `uninstall` | `uninstall <pkg>` | `adb uninstall` | `pm uninstall` | 同上 |
| `shell` | `shell <cmd>` | `adb shell` | 直接 exec（shell uid） | 同上 |
| `push` | `push <local> <remote>` | `adb push` | 分帧传文件 + `cp` | 同上 |
| `pull` | `pull <remote> <local>` | `adb pull` | 分帧取文件 | 同上 |
| `logcat` | `logcat` | `adb logcat` | `logcat` 命令 | 同上 |
| `forward` | `forward <local> <remote>` | `adb forward` | 需自建端口转发 | not_supported（引导开无线调试） |
| `reverse` | `reverse <remote> <local>` | `adb reverse` | 无法等价 | not_supported（引导开无线调试） |

> 注：`reverse`/`forward` 需要手机反向/端口转发，Shizuku 通道下无法等价实现。第一版在
> Shizuku 通道下直接报错，且**明确提示用户「请开启无线调试后重试」**（真 adb 通道下才有
> 等价能力）。真 adb 通道下是否实际支持 `reverse`/`forward` 由后续按需扩展，一期先不承诺。

### 2.3 错误码

| code | 含义 |
|---|---|
| `device_not_found` | serial 对应手机不在线 |
| `not_supported` | 命令或当前通道不支持 |
| `requires_wireless_debug` | 当前通道（Shizuku）无法等价，需用户开启无线调试后重试 |
| `transport_unavailable` | 真 adb 未配对、Shizuku 未授权，两条通道都不可用 |
| `exec_failed` | 命令执行失败（携带 stderr/exit_code） |
| `timeout` | 执行超时 |

> `requires_wireless_debug` 与 `not_supported` 的区别：前者是「当前通道能力不足，换通道即可」，
> 报错文案必须引导用户开无线调试；后者是「本工具整体不支持该能力」。二者要给不同的 stderr 提示。

## 3. 沙盒侧（mobiled）

### 3.1 `remote-adb` CLI

独立可执行文件（编进沙盒镜像），用法与 adb 对齐：

```
remote-adb devices
remote-adb install -r app.apk
remote-adb shell pm list packages
remote-adb push local.txt /data/local/tmp/remote.txt
remote-adb logcat -d
```

实现：解析 argv → 编码成操作意图请求 → 发到 mobiled 的 `/exec` 端点（HTTP/loopback）→
等 mux 回传 → 按 stdio/exit code 输出。

### 3.2 mobiled `/exec` 端点

- 路径 `POST /exec`（复用现有 `auth` 中间件），body 为操作意图 JSON。
- mobiled 通过 hub 的 smux 会话反向 `OpenStream()`，把意图发给对应 serial 的手机 App。
- 等待 App 回传结果，以响应返回给 `remote-adb`。

## 4. 手机 App 侧（mobile-connector）

### 4.1 命令分发器（新增，Go 层）

在现有 `dialOnce` 的 `AcceptStream()` 循环里，区分两类流：
- adbd 流（现状，桥接到手机 adbd）
- 命令流（新增，用帧头区分），交给命令分发器

命令分发器解析操作意图 → 选择通道执行 → 回传结果。

### 4.2 双通道执行器（Kotlin 层，因为 libadb / Shizuku 都是 Java 库）

Go 层无法直接调 libadb / Shizuku，因此命令分发器（Go）通过桥接调用 Kotlin 层的执行器：

```
Go 命令分发器 ──(gomobile 桥)──▶ Kotlin 执行器
                                   ├─ AdbExecutor   (libadb-android)
                                   └─ ShizukuExecutor (Shizuku UserService)
```

- `AdbExecutor`：移植 dsh-Go 的 `AdbStarter`（mDNS 发现端口 + `pair` 6 位码 + `connect`），
  以及 `AdbKeyStore`（密钥持久化，免重复配对）。
- `ShizukuExecutor`：移植 dsh-Go 的 `ShizukuStarter`（`bindUserService` → shell uid 服务）。

### 4.3 统一契约

两个执行器都实现同一个接口（形态对齐 dsh-Go `PrivilegedChannel`）：

```
exec(op: String, args: Map): ExecResult  // stdout/stderr/exit_code/error
```

命令分发器只看这个接口，不关心底层是真 adb 还是 Shizuku。

## 5. 图像面（独立推流）

- 手机 App 侧新增抓屏编码（MediaProjection + MediaCodec H.264），走独立通道（现有 WSS 或新增）。
- 沙盒侧复用 mobiled 现有 `ScreenSink` / WebRTC 管线，喂 H.264 给浏览器观众。
- 命令通道的断连/重连不影响图像流，反之亦然。

## 6. 关键决策与取舍

1. **不透明传 adb 协议**：`remote-adb` 是语义化 RPC，不是 adb server。代价是 scrcpy/Appium
   等真 adb 客户端不互通；好处是双通道（真 adb / Shizuku）能等价实现，且免配对路径可用。
2. **不支持的能力明确报错，并引导换通道**：`reverse`/`forward` 等通道无法等价的能力，在 Shizuku 通道下
   返回 `requires_wireless_debug`，报错文案引导用户「开启无线调试后重试」；本工具整体不支持的子命令返回
   `not_supported`。不静默降级。
3. **图像独立**：从命令面彻底解耦，后续可单独演进（如换抓屏方案）。
4. **命令复用现有 smux**：不新增常驻连接，用帧头区分命令流与 adbd 流。

## 7. 不做什么（本设计明确排除）

- 不做真 adb 协议透传（`remote-adb` 不是 adb server）。
- 不做 `root`/`remount`/`sync`/`jdwp` 等子命令。
- 不做多手机并发命令的复杂调度（首版单设备 + serial 寻址）。
- 不做图像面与命令面的强一致保证（允许各自独立重连）。
