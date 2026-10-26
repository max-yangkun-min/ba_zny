# 技术设计：连接手机（phone）

需求与本期边界见 [requirements.md](requirements.md)，任务拆分见 [tasks.md](tasks.md)。
实验原型在仓库外的 `mobile_exp`（`gateway` + `relay-tunnel` + `blade-mobile-connector`），
本文只记录移植后与原型不同的部分。

## 1. 架构概览

```mermaid
flowchart LR
  App[手机 App<br/>blade-mobile-connector] -- 出站 TCP + smux --> BA[BA 公网入口<br/>/api/mobile/hub]
  BA -- 服务级 token<br/>SMUX over WS --> D[隧道服务 blade-mobiled<br/>用户沙盒容器内]
  D -- 127.0.0.1:615x --> ADB[沙盒内 adbd 客户端<br/>adb devices]
  D -. scrcpy-server 投递 + adb reverse .-> App
  D -- WHEP 信令 + ICE --> Browser[会话右侧「手机」面板]
  BA -- REST 代理 --> Browser
  Agent[沙盒里的智能体] -->|bash: adb ...| ADB
```

四条链路，全部以沙盒容器为中心：

1. **隧道**：手机拨 BA，BA 找到该用户正在跑的沙盒，把字节流转给沙盒里的隧道服务；
   隧道服务把每台手机发布成 `127.0.0.1:<端口>` 的 adb 入口。`adb devices` 里看到的就是它。
2. **操作**：智能体在沙盒里直接调 `adb`，不经过 BA。这是本设计最重要的简化——
   adb 流量只在容器内走一圈，不需要任何转发规则。
3. **画面**：隧道服务在容器内 `adb push scrcpy-server` 并拉起，拿到 H.264 流后用 pion
   出 WebRTC；浏览器直接和容器内进程做 WHEP 信令 + ICE。
4. **控制面**：添加手机、启用手机、设备列表、画面信令的入口都在 BA 的会话级 REST 上。

## 2. 硬性不变量

| 编号 | 约定 |
| --- | --- |
| I1 | 手机只发布在**它所属用户**的沙盒里；隧道服务拒绝任何不属于本沙盒用户的连接 |
| I2 | 一个用户最多一个隧道服务实例，只在 default 沙盒里启动；启动失败降级，不阻断沙盒创建/复用 |
| I3 | `adb` 是容器内的普通命令行能力，智能体和工作区工具都直接用它；不新增执行环境类型 |
| I4 | 画面只读；没有观众时不编码（scrcpy-server 随最后一个观众退出） |
| I5 | 手机密钥（长期凭据）只以摘要形式落库，明文只出现在手机 App 本地 |
| I6 | 添加手机、启用手机、看画面都要过会话归属校验；跨用户一律 404 |

## 3. 入口归属：为什么隧道接入口放在 BA 的 Python 路由里

原型里手机直接连 gateway 的一个裸 TCP 端口（`:7000`）。这条路在生产上走不通：
正式部署的公网入口是 nginx + Go `ba`，新增一个裸 TCP 监听意味着改 nginx 的 `stream` 块、
改容器编排和端口映射，而且这个入口没有鉴权，只能靠共享密钥。

**改成：手机拨 BA 的 HTTPS/WSS 入口，BA 把这条连接转给沙盒里的隧道服务。**

- 手机侧：`GET /api/mobile/hub`（WebSocket 升级），Bearer 头带手机密钥。
- BA 侧：`server/routes/mobile_phone_repo.py` 里新增这个 WS 路由（**不新开端口、
  不改 Go 路由表、不改 nginx**）。它做鉴权、查库、找到用户沙盒、连上隧道服务的内网端口，
  然后双向泵字节。
- 隧道服务侧：同一个端口既收 **WebSocket 字节流**（另一种 framing），也接受
  「直接 TCP」（供 `bin/mobiled` 独立运行和本地联调）。它不认识鉴权——
  它只信任「BA 已经校验过、并且这条连接带的服务级 token」。

**为什么不做成 Go 路由。** Go 侧要按 `ba/internal/server/README.md` 的规则改
`server.go` 的路由表并重新生成 nginx include，而这条路径没有性能诉求
（每用户一条长连接），实际工作都是 IO 泵加 smux 解析。放在 Python 不会拖慢热路径：
握手和查库各一次、之后只是 `asyncio` 的双向拷贝。**这一点要在 PR 里给出证据**：
握手路径不能有同步 IO，查库必须走已有的 `asyncio.to_thread` 包装。

> 如果后面要把它迁到 Go（例如手机并发上来了），迁移面只有「鉴权 + 找沙盒 + 连端口」
> 这三步，隧道服务侧的 WS 入口不变。

**SMUX over WS 的 framing**（这是原型没有的部分）：

```
WS binary message := 1 byte kind ++ payload
  kind 0 = smux data   payload = smux 帧（verbatim）
  kind 1 = keepalive   payload = 空
```

- 隧道服务侧用 `io.Pipe` 把 WS message 还原成字节流喂给 smux；BA 侧不需要理解。
- WS 关闭等于隧道断开，两端都按既有逻辑清理。

## 4. 沙盒内的隧道服务 `blade-mobiled`

新目录 `mobiled/`（Go module，和 `browserd/` 同级），产物名 `blade-mobiled`，
注入路径 `/usr/local/bin/blade-mobiled`，逻辑日志 `/tmp/blade-mobiled.log`。

### 4.1 从哪里来

| 原型 | 移植后 |
| --- | --- |
| `relay-tunnel/hub`（smux 服务端、每设备一个本地端口、`Splice`） | 进 `mobiled/internal/hub`，去掉「按名字覆盖」语义，改为按 `serial` 复用 |
| `gateway/source.go`（scrcpy-server 投递、`adb reverse localabstract:`、12 字节帧头解析） | 进 `mobiled/internal/capture` |
| `gateway/webrtc.go`（pion peer、H.264 `profile-level-id=64001f`） | 进 `mobiled/internal/rtc` |
| `gateway/webrtc.go` 的 `/api/device/whep` handler | 进 `mobiled/internal/rtc`，路径保持 `POST /whep?device=` |
| `gateway/status.go`/`api.go` 的探针 | 进 `mobiled/internal/status`，字段语义保留 |
| `gateway/console.go`（657 行毛坯控制台） | **不移植**。UI 在 `web/apps/web` 重写 |
| `gateway/adbattach.go`（`adb connect`） | **需要**，见 4.2 |
| `gateway/lan_start.go`（局域网直连） | **本期不做** |
| `pipeline.go` 的 `-source test`（ffmpeg） | **不移植**。生产路径只要 `adb`，见 4.4 |
| `gateway/qr.go`（APK 下载二维码） | 进 BA 的添加手机界面，不进沙盒 |

### 4.2 端口与 `adb connect`（原型没写清、我们必须处理的一点）

hub 只是「在本机某端口监听」，adb 客户端并不知道这个端口。原型靠
`gateway/adbattach.go` 在设备上线时主动 `adb connect 127.0.0.1:6155`。

移植后保留这个动作，但要注意方向：

- `adb connect` 是去连一个 **adbd 服务端**。原型能工作，是因为 hub 的监听端口会把
  连进来的字节原样喂给手机的 `adbd`，也就是「本机端口 == 一个 adbd」。
- 因此隧道服务在**每台设备上线后**执行一次 `adb connect 127.0.0.1:<端口>`，
  设备下线时执行 `adb disconnect`。

**验收必须真的跑一次 `adb devices`**（见 tasks 的验证项）。如果 `adb connect` 在容器里
拿到 `unknown host service` 或 `handshake failed`，说明这个方向不成立，退路是让
adb 客户端走 hub 提供的 `tcp:` 直连（`adb -s` 不接受任意 TCP，届时需要重新评估），
这条退路写进 tasks 的「未验证项」。

### 4.3 端口分配

- 容器内固定区间：`6410` 起（避开 browserd 的 9223、runner daemon 的端口池）。
- 每台设备占一个端口，按接入顺序递增，区段 200。
- 隧道服务自己不起任何对外监听端口，只用内网回环；BA 通过 BSS 镜像入口连它
  （见第 5 节），不经过端口映射。

### 4.4 采集与依赖

生产路径只需要三样东西，全部在基础镜像里：

| 依赖 | 用途 | 放置 |
| --- | --- | --- |
| `adb`（platform-tools） | 隧道上线、`push`、`shell`、`reverse` | 镜像层 |
| `scrcpy-server`（scrcpy 4.x 的单个可执行文件） | 临时投递到 `/data/local/tmp`，用完即删 | 镜像层，固定路径 `/usr/local/lib/scrcpy-server` |
| `blade-mobiled` | 隧道服务 | 后端字节注入（同 browserd） |

**不需要 ffmpeg**：scrcpy-server 直接产 H.264，pion 直接转发，不转码。
原型的 `-source test`（合成测试源）只在本地开发用，不进镜像，也不进生产代码路径。

## 5. BA 如何连到沙盒里的隧道服务

browserd 的既有做法是「容器端口映射到宿主随机端口 + BA 直连宿主端口」。本设计**沿用这一套**：

- `mobiled` 占容器内固定端口 `MOBILED_CONTROL_PORT = 6410`（HTTP + WHEP 信令），
  与 browserd 一样由后端在建容器时发布到宿主回环。
- 这要求 BSS 的 `EnsureRunningResponse` 增加一个 `mobiled_host_port` 字段，
  对应地 `_blade_sandbox_pb` 需要按 `regenerate.sh` 重新生成——**这是本设计唯一跨越
  到 blade-sandbox-service 仓库的改动**，列为前置依赖。
- 在 BSS 未提供该字段之前，BA 侧可以先走「端口即容器内端口、由 BSS 开发模式
  的 `app_ports` 对齐宿主端口」这条现有路径做联调；正式交付必须有 `mobiled_host_port`。

**WebRTC 的 UDP 不走这条路径**：pion 在容器内监听 UDP，候选地址是容器 IP，
浏览器拿不到。见第 6 节。

## 6. 画面通道：先跑 WebRTC，代价与退路写在这里

### 6.1 本期选型

直接复用原型的 WebRTC：浏览器 `RTCPeerConnection` → `POST /whep` 拿 answer。
信令经 BA 代理（`POST /api/sessions/{sid}/phone/whep`），媒体走 P2P。

**已知限制（属于「先跑看看」的部分，不当作完成的判据）：**

1. 容器在 bridge 网络里，pion 的 host candidate 是容器内网 IP，公网浏览器连不上；
   容器内也不显示宿主的公网地址。所以**期望的成功条件是：BA 与浏览器在同一台机器/同一内网**。
2. 跨公网必须补 ICE（宿主公网 IP 的 candidate + 映射的 UDP 端口，或 TURN）。
   这不在本期，写进 tasks 的「未验证 / 后续」。
3. 静态画面不出帧是 `MediaProjection` 的固有行为（原型 README 已记录），
   面板必须把「没有新帧」和「连接失败」区分开（需求 5.2）。

### 6.2 退路（本期不实现，留设计位置）

如果跨公网这条打通不了，退路是「沙盒内转码成 MJPEG，复用 browserd 的 WS 帧协议」。
代价是镜像多一个 ffmpeg，收益是**零 ICE 问题**：WS 走已有代理通道，浏览器只要一个
`<img>`。这条退路要在第 9 节的联调结论出来之后再决定，现在不预先写代码。

## 7. 数据模型

### 7.1 新表 `phone_devices`（设备台账）

放 `server/src/blade_agent/server/db_models.py`，与 `daemon_instances` 同层
（同一个 `workspace/.sessions.db`）。

```python
class PhoneDeviceRow(Base):
    __tablename__ = "phone_devices"
    __table_args__ = (
        sa.UniqueConstraint("user_id", "serial", name="uq_phone_user_serial"),
        sa.Index("idx_phone_devices_user", "user_id"),
    )

    id = sa.Column(sa.Text, primary_key=True)          # pmd_<12 hex>
    user_id = sa.Column(sa.Text, nullable=False)
    serial = sa.Column(sa.Text, nullable=False)        # 手机 ro.serialno，设备身份
    label = sa.Column(sa.Text, nullable=False)         # 「Pixel 8」「Pixel 8 (2)」
    model = sa.Column(sa.Text, nullable=True)          # Build.MODEL
    android_version = sa.Column(sa.Text, nullable=True)
    secret_hash = sa.Column(sa.Text, nullable=False)   # sha256(手机长期密钥)
    session_id = sa.Column(sa.Text, nullable=True)     # 已启用的会话，NULL = 未启用
    enabled_at = sa.Column(sa.Text, nullable=True)
    created_at = sa.Column(sa.Text, nullable=False)
    last_seen_at = sa.Column(sa.Text, nullable=True)
```

设计取舍：

- **`serial` 是设备身份，不是 `label`。** 原型按 `Build.MODEL` 认设备，两台同型号会互相顶掉
  （`relay-tunnel/README.md` 自己列为已知缺陷）。用 `ro.serialno` 一次解决。
- **`session_id` 直接挂在设备上，而不是另起关联表。** 一台手机同一时刻只服务一个会话
  （需求 5：画面只跟一个当前设备走；`adb` 也是同一个容器里的同一台设备），
  多对多只会造出「同一台手机被两个会话抢」这种无意义状态。
- `secret_hash` 只存摘要，契约见 I5。
- **不加外键**（与仓库既有表一致），会话删除时按 `session_id` 清理。

迁移：新增 alembic revision，`down_revision = "b38d6c1420af"`（当前唯一 head），
`op.create_table` + 索引，用 `_table_exists` 做幂等保护。

### 7.2 新表 `phone_pairing_codes`（连接码）

```python
class PhonePairingCodeRow(Base):
    __tablename__ = "phone_pairing_codes"
    code = sa.Column(sa.Text, primary_key=True)        # 8 位大写字母数字，撞了就重试
    user_id = sa.Column(sa.Text, nullable=False)
    expires_at = sa.Column(sa.Text, nullable=False)    # 30 分钟
    used_at = sa.Column(sa.Text, nullable=True)
    created_at = sa.Column(sa.Text, nullable=False)
```

用独立表而不是塞进 `phone_devices`：连接码在配对成功前**还没有设备身份**，
而且它是短生命周期、可能被丢弃的（用户点了添加但没去连）。

### 7.3 在线口径

不新增心跳表。**在线 = 隧道服务当前的设备列表里有它**，由 BA 在请求时实时问隧道服务
（`GET /devices`，一次容器内 HTTP，毫秒级）。这比「看库里的心跳时间」准，
也符合「adb 到底能不能连上」这个用户真正关心的问题。

库里的 `last_seen_at` 只作诊断用，不参与在线判定。

## 8. 服务端

### 8.1 新模块

| 文件 | 职责 |
| --- | --- |
| `server/.../phone_device_store.py` | `phone_devices` / `phone_pairing_codes` 读写；label 去重；`serial` 复用 |
| `server/.../routes/mobile_phone_repo.py` | 用户面 REST（添加/列出/启用/信令/健康）+ `/api/mobile/hub` WS 接入口 |
| `server/.../_phone_tunnel.py` | 找用户沙盒、连 mobiled、双向泵 WS↔smux 字节流 |
| `server/alembic/versions/<rev>_phone_devices.py` | 建两张表 |

### 8.2 REST 接口

用户面（都要登录 + 会话归属校验）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/phone/devices` | 账号下全部手机（不含 `session_id` 过滤），带在线状态 |
| POST | `/api/phone/pairing-codes` | 生成连接码，返回 `{code, expires_at, hub_url}` |
| POST | `/api/phone/pair` | **手机 App 调用**：用连接码换长期密钥，body `{code, serial, model, android_version}`，返回 `{phone_id, secret, hub_url}` |
| GET | `/api/sessions/{sid}/phones` | 本次会话可用的手机 + 账号下其他手机（带 `enabled`） |
| PUT | `/api/sessions/{sid}/phones/{phone_id}/enabled` | body `{enabled}`，幂等 |
| DELETE | `/api/phone/devices/{phone_id}` | 删除一台手机（同时断开隧道、清空会话绑定） |
| GET | `/api/sessions/{sid}/phones/{phone_id}/health` | 隧道状态 / 编码器状态 / 最后出帧时间 |
| POST | `/api/sessions/{sid}/phones/{phone_id}/whep` | WHEP 信令，body 是 SDP offer，返回 answer |
| POST | `/api/sessions/{sid}/phones/{phone_id}/wake` | 强制拉起采集（用户点「刷新画面」时） |

`enabled` 用 PUT + 布尔，与远程电脑同一套语义（勾选框对应幂等 PUT）。

`/api/phone/devices` 和 `/api/phone/pairing-codes` 不带会话，因为添加手机是账号级动作
（和「生成电脑连接密钥」同层级）。

`POST /api/phone/pair` 是**免登录**的（手机 App 还没有账号概念），凭据就是一次性连接码
本身：码 8 位、30 分钟、只能成功一次，成功时同时占用掉它。它返回的 `secret` 是这台手机
的长期密钥，**只在这一刻返回一次**（库里只存摘要，见 I5）；重复调用同一个码一律 409。

### 8.3 隧道接入口

```
GET /api/mobile/hub     (WebSocket)
  Authorization: Bearer <手机长期密钥>
  X-Blade-Phone-Serial: <ro.serialno>
```

流程：

1. 用 `secret_hash` 查 `phone_devices`，找不到就 401（**不区分「密钥错」和「设备不存在」**）。
2. 查该用户正在跑的 default 沙盒。没在跑 → 501 语义的关闭码 + 可读原因
   （不为了接一台手机而唤醒沙盒；用户打开设置页看手机列表时会正常唤醒）。
3. 连 mobiled 的 hub 入口，附服务级 token 和 `phone_id`，然后双向泵字节。
4. 成功泵通的第一次，把 `last_seen_at` 更新一次（之后不再逐帧写库）。

**多 worker 问题**：这条 WS 是长连接，落在哪个 worker 由 nginx 的 `$remote_addr` hash 决定。
它不持有跨请求状态（每个请求都重新查库、重新连 mobiled），所以**不需要**
像 daemon 那样钉到专属 worker。这一点和 `/ws/daemon` 的处境不同，要在 PR 里写清楚，
避免后来的人照抄 daemon 的钉住方案。

### 8.4 智能体侧工具

**本期不新增 lazy tool、也不新增 `blade` 子命令。** 智能体直接
`adb -s 127.0.0.1:6155 shell ...`。理由：

- `adb` 是它本来就会的成熟 CLI，包一层等于在 `blade` 下重复实现 adb 的选项；
- 项目约定是「通用能力优先预装独立 CLI 让智能体直接调用」（AGENTS.md「平台边界」）。

沙盒里额外放一个只读的小脚本 `/usr/local/bin/phone-devices`，打印
「名字 / adb 序列号 / 系统版本」，让模型不用记端口映射；这个脚本是**平台自述**，
不是 adb 的包装。

## 9. 投放与建议流程

### 9.1 添加手机（设置 → 设备与连接）

1. 用户点「添加手机」→ `POST /api/phone/pairing-codes` → 界面显示连接码、
   hub 地址（`window.location.origin` 的 `wss://` 形态）和 App 下载入口。
2. 用户在手机 App 里填 hub 地址 + 连接码。App 用连接码换长期密钥
   （`POST /api/phone/pair`，body `{code, serial, model, android_version}`），
   保存地址 + 密钥，然后建隧道。
3. 界面轮询 `/api/phone/devices`，出现新设备即显示「已连接」，并把 App 引导到
   「开启无线调试」这一步（没有 root 时只能用户手动开启，这是 Android 平台限制）。

### 9.2 智能体的建议流程（写进 Skill，不写死步骤）

```
查看手机 → 开启无线调试（用户手动一次）→ adb devices 确认 → adb shell 探索
```

Skill 只写：什么时候该用手机、`adb -s` 要带序列号、静态画面不出帧不是故障、
一次只操作一台。**易错点等真踩到了再补。**

## 10. 前端

### 10.1 连接器面板

`web/apps/web/src/agent/chat-host/connector-sections.tsx` 目前只有
`ConnectorComputerSection` / `ConnectorAccountsSection` 两个分区。新增
`ConnectorPhoneSection`，渲染在「电脑」分区下面：

- 复用 `ComputerPickerPanel` 的交互形态（勾选框 + 在线点 + 空状态引导），
  但列表数据与判定来自新的 `client.phones` 资源，**不在 `apps/web` 里另写一份状态判定**
  （AGENTS.md 的平台约定）。
- 新增 `PhonePickerPanel.tsx`，与 `ComputerPickerPanel.tsx` 同级。
- 「添加手机」按钮走 `ConnectorActions.onAddPhone` → `openSettings("runtime")`，
  与 `onConnectComputer` 同一条路径；`SettingsTab` 不变（仍在 runtime 里）。

### 10.2 SDK（`@blade-hq/agent-client`）

新增 `web/packages/agent-client/src/resources/phones.ts`：

```ts
export interface PhoneDevice { id, label, serial, model, androidVersion, online, enabled, sessionId }
export type PhoneState = "enabled" | "offline" | "idle"
export function phoneState(phone: PhoneDevice): PhoneState   // 唯一判定
export class PhonesResource {
  listAccount(): Promise<{ phones: PhoneDevice[] }>
  listForSession(sessionId): Promise<{ phones: PhoneDevice[] }>
  setEnabled(sessionId, phoneId, enabled): Promise<PhoneDevice>
  remove(phoneId): Promise<void>
  health(sessionId, phoneId): Promise<PhoneHealth>
  whep(sessionId, phoneId, offerSdp: string): Promise<string>
}
```

WHEP 的 SDP 是纯文本请求体，`BladeClient.json()` 会强制 JSON 序列化。信令走
**已有的** `client.textFromInit(path, { method: "POST", body: offer, headers: { "content-type": "application/sdp" } })`
——它是 `fetch` 的薄封装，会带 bearer token，**不能用裸 `fetch`**（AGENTS.md 的尖锐边界）。

### 10.3 右侧「手机」页签

- `FileAreaTab` 联合类型加 `"phone"`，`TAB_META` 加 `phone: { label: "手机", icon: Smartphone }`。
- `buildPlainFileAreaTabs` / `resolveActivePlainFileAreaTab` 加 `hasPhonePreview` 入参，
  与 `hasBrowserMirror` 同形。
- 可用性判定新文件 `right-panel/use-phone-available.ts`，照
  `use-browser-mirror-available.ts` 的结构（探 `/phones` 有没有 enabled 的设备）。
- 面板组件 `web/apps/web/src/components/phone/PhoneMirror.tsx`：
  - 内部持有 `RTCPeerConnection`，`POST /whep` 拿 answer；
  - 视频元素 `playsinline muted autoplay`，与原型一致；
  - **状态机**：`idle → connecting → live → failed`，并把「已连接但没有新帧」渲染成
    `live` + 一个「画面未变化」的角标，不渲染成错误（需求 5.2）；
  - 关闭面板时 `pc.close()`，触发隧道服务侧观众计数归零。

**为什么这一版不做进 SDK 的 `agent-react`。** 需求里只有内置 Web 要这个面板
（扩展侧栏和嵌入式宿主没有「会话右侧」这个概念）。按「能力先进 SDK」的规矩，
如果后面扩展也要看画面，再把 `PhoneMirror` 的传输层提到 `agent-react`；
本期只把**数据层和判定**放进 `agent-client`（10.2），UI 留在 `apps/web`。

## 11. 智能体上下文

### 11.1 注入点

新增 `host/src/blade_agent/host/prompting/builtin/connected_phones.py`，
照 `connected_computers.py` 的形态：

- `kind="runtime-context"`, `form="diff"`, `key="connected-phones"`，order 361（紧跟 remote computers 的 360）；
- 内容只有模型猜不到的事实：设备显示名、adb 序列号、Android 版本、一句
  「用 `adb -s <序列号>` 操作」；
- 没有启用的手机时返回 `Absent()`，不是空字符串。

数据来源：`ContextServices` 增加 `connected_phones` fetcher，由
`orchestrator/runtime_services.py` 按 `connected_computers` 同样的方式注入，
server 侧在 `deps.py` 里注册 `_connected_phones_diff`（同样用 `form="diff"` 的
快照比对，`__UNCHANGED__` 短路）。

**注意**：`deps.py` 的 `_connected_computer_snapshots` 是进程内字典，多 worker 下
每个 worker 各有一份快照。手机这条沿用同样做法（与既有实现保持一致），
不在本期修改投影机制。

### 11.2 Skill

`builtin/skills/sandbox-phone/SKILL.md`：
什么时候用（用户说「在我手机上」「点点我手机里的 App」）、怎么确认设备在
（`phone-devices` 脚本）、`adb -s` 必须带序列号、只操作被启用的那台、
静止画面不出帧不是故障。控制在 20000 字符以内（预计 3–4k）。

## 12. 前置依赖与外部改动

| 依赖 | 内容 | 归属 |
| --- | --- | --- |
| blade-sandbox-service | `EnsureRunningResponse.mobiled_host_port`（第 5 节） | 外部仓库，前置 |
| 镜像 | `adb`（platform-tools）+ `scrcpy-server` 进 `cicd/Dockerfile.base` | 本仓库 |
| 后端 | `mobiled` 的构建阶段与 `dist/` 落位（照 `browserd` 的写法） | 本仓库 |
| 手机 App | `blade-mobile-connector` 改配对流程（连接码换密钥）、上报 `serial`、前台服务 + 开机自启、WS 隧道 | 本仓库（`cli_mobile/` 或迁入） |

## 13. 测试策略

| 层 | 内容 |
| --- | --- |
| Go 单测 | `mobiled/internal/hub` 的端口分配与 `serial` 复用；WS framing 的编解码；隧道断开时的设备清理 |
| Python 单测 | `phone_device_store`（label 去重、serial 复用、连接码一次性/过期）；路由的归属校验与 404；`/api/mobile/hub` 的 401 与「沙盒没在跑」路径；deps 的 diff 快照 |
| SDK 单测 | `phoneState` 判定、`PhonesResource` 的路径与请求体 |
| 前端单测 | `tab-resolution` 的 phone 页签、`ConnectorPhoneSection` 的空状态与勾选 |
| 真实链路（必须） | 沙盒里 `adb devices` 能看到手机、`adb shell echo` 通、画面出帧。这条要真机验证，不能用 mock 代替（任务 8） |

## 14. 安全考虑

- 手机密钥：32 字节随机，只存 sha256；握手比较用常数时间比较；明文只在
  `POST /api/phone/pair` 的响应里出现一次。
- 手机存下的 hub 地址由服务端从请求的 `Origin`/`Host` 推导后返回，**不接受手机侧手填的
  任意域名**——填错域名等于把长期密钥送到别人手里。
- 连接码：8 位、30 分钟、一次性；生成时与已有码撞了就重试。
- 隧道服务只信「已带服务级 token 的连接」，自己不做用户鉴权；token 由后端每次连接时下发，
  与 browserd 的 `X-Browserd-Token` 同机制。
- **不许把用户 bearer token 透给沙盒**：与 `session_browser.py` 的 `_strip_session_param`
  同样的理由——沙盒里的代码可执行、属主是 root，泄一个 token 等于越过沙盒边界。
  `/api/mobile/hub` 与 WHEP 代理都要显式剥掉前端带来的 `token=` 查询参数。
- adb 本身没有任何鉴权：能操作沙盒的人就能操作接进来的手机。这是「隧道落在用户自己的
  沙盒里」的直接推论，也是为什么 I1（跨用户不可见）必须是硬约束。

## 15. 真机联调结论（2026-10-23）

用真实 Redmi（`ro.serialno` 已上报）跑通了完整链路，验证了设计里两处标注为
「未验证」的假设，也暴露出三个单测覆盖不到、只有真实链路才会现形的问题。

### 15.1 已验证

| 假设 | 结论 |
| --- | --- |
| **4.2 的 `adb connect` 方向** | **成立**。`adb connect 127.0.0.1:6411` 成功，`adb devices` 显示 `device`，`adb -s 127.0.0.1:6411 shell getprop ro.product.model` 返回真机型号。并发两条 `adb shell` 互不影响。设计里的「退路」不需要启用。 |
| **画面** | scrcpy-server 投递成功，协商出 `574x1280 h264`，`WHEP` 返回 201，实测出帧。 |
| **观众归零停采集** | 15s ICE 超时后 viewer 归零，采集停止，手机上的 scrcpy-server 进程退出（`ps` 计数 0）。 |
| **掉线清理** | 断开隧道后约 20s（正好一个 `ProbeInterval`）设备从列表消失，`adb disconnect` 一并摘掉条目。 |

### 15.2 三个只有真机能暴露的缺陷（已修复，均有回归测试）

1. **WebSocket 入口的读循环与握手互锁。** 入口先 `select` 等 hub 的握手结果，
   而 hub 阻塞在读 hello——hello 却只能由那个还没启动的读循环送进来。双方互等，
   隧道静默超时。修：先起读循环，再等结果。
2. **握手应答与 smux 抢同一条流。** smux 会话一建立就写 keepalive NOP 帧；
   入口先建会话再发应答，于是手机把 NOP 当成了 `{"ok":true}`，接着把真正的应答
   当作 smux 帧解析，报 `invalid protocol` 并立刻掉线。同一处还有第二次：
   `websocketbin` 又补发了一遍应答。修：**应答必须在 smux 建立之前写出，且只写一次**。
3. **投屏拿 serial 当 `adb -s`。** 隧道的 adb 地址是 `127.0.0.1:6411`，手机序列号
   是设备槽的键，adb 从没见过它。每次投屏都报 `device not found`，而设备列表
   一切正常。修：`Relay` 显式接收 adb 地址。

这三个问题的共同点值得记住：**单元的 hub 测试里只有一个写者、只有一条流**，
所以「两个人抢同一个流」这类缺陷在那一层永远测不出来；它们需要真实的
WebSocket + 真实 smux 客户端 + 真机才会现形。

### 15.3 仍然未验证

- **跨公网 WebRTC**：本轮全部在本机回环 + 同网段完成，设计 6.1 的限制不变。
- **BSS 的 `mobiled_host_port`**：本轮直接用本地 TCP 端口联调，该字段仍未落地。
- **沙盒内的实际运行**：本轮跑在开发机的 `blade-mobiled` 上，容器内的端口发布、
  `adb` 与 scrcpy-server 就位是下一轮（部署镜像后）的验证内容。
