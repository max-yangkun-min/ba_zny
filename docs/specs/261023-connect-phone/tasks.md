# 实施计划：连接手机（phone）

需求见 [requirements.md](requirements.md)，设计见 [design.md](design.md)。
编号引用设计里的不变量（I1–I6）分节。

整体交付：一个工作分支累积提交，一个非 draft PR。每个任务一个实现 commit。

- [ ] 1. 前置：镜像依赖与 BSS 端口字段
  - `cicd/Dockerfile.base` 装 `adb`（platform-tools）与 `scrcpy-server`（固定路径
    `/usr/local/lib/scrcpy-server`，Go 侧 `SCRCPY_SERVER` 环境变量可覆盖）
  - 确认镜像体积增量与离线部署可用性（不引入 ffmpeg，见设计 4.4）
  - 与 blade-sandbox-service 协调 `EnsureRunningResponse.mobiled_host_port`；
    字段未就绪前，BA 侧用现有 `app_ports` 宿主端口对齐路径联调
  - _需求：需求 3.1、需求 3.4；设计 4.4、5、12_

- [ ] 2. `mobiled` 骨架与隧道接入
  - 新目录 `mobiled/`（Go module，`go.work` 加一项），`main.go`：flag、日志、信号处理
  - `mobiled/internal/hub`：从 `mobile_exp/relay-tunnel/hub` 移植，改为按 `serial` 复用设备槽、
    端口区间从 6410 起、设备上线 `adb connect` / 下线 `adb disconnect`（设计 4.2）
  - WS framing（设计第 3 节）：`kind 0/1` 解包成 `io.Pipe` 喂 smux
  - 服务级 token 校验（常数时间比较）
  - 单测：端口分配、`serial` 复用、framing 编解码、断开清理
  - _需求：需求 2.2、2.3、2.4、需求 3.1–3.3、需求 7.2；设计 4、I1_

- [ ] 3. `mobiled` 画面通道
  - `mobiled/internal/capture`：从 `mobile_exp/gateway/source.go` 移植 scrcpy-server 投递、
    `adb reverse localabstract:`、12 字节帧头解析、SPS/PPS/IDR 重放
  - `mobiled/internal/rtc`：从 `gateway/webrtc.go` 移植 pion peer、`/whep`、
    viewer 计数归零时停采集（I4）
  - `mobiled/internal/status`：设备列表、编码器状态、最后出帧时间
  - 单测：帧解析、观众增减与采集启停的时序
  - _需求：需求 5.1、5.4；设计 4.1、6.1、I4_

- [ ] 4. 沙盒注入与启动（两条 provider 路径）
  - `host/.../sandbox/_docker_mobiled.py` + `_grpc_mobiled.py`：照 browserd 的形态
    注入 `blade-mobiled`、起进程、探活自愈（TTL 缓存）、从容器推导 endpoint
  - 接进 `_ensure_browserd` 的三个调用点（`docker_container_create.py:330`、
    `docker.py:756`、持久容器快路径 `docker.py:635`）与
    `sandbox_service_provider.py::_ensure_container` / `resolve_*_endpoint`
  - 只在 `sandbox_type == "default"` 里启动；失败降级为 warning（I2）
  - `_docker_provider_utils.resolve_mobiled_binary()`（照 `resolve_browserd_binary`）
  - `cicd/Dockerfile` 与 `Dockerfile.release` 加 `mobiled-build` 阶段并落位
  - 单测：失败不阻断建容器、只在 default 启动、探活 TTL 语义
  - _需求：需求 3.4、3.5；设计 4、I2_

- [ ] 5. 数据模型与设备台账
  - `db_models.py`：`PhoneDeviceRow`、`PhonePairingCodeRow`（设计 7.1、7.2）
  - alembic revision（`down_revision = "b38d6c1420af"`，两张表 + 索引，幂等保护）
  - `server/.../phone_device_store.py`：连接码生成/消费、label 去重、`serial` 复用、
    `session_id` 绑定与清理、`secret_hash` 校验
  - 单测：同名递增、serial 复用、连接码一次性/过期/跨用户
  - _需求：需求 1.2–1.6、需求 2.2、需求 7.5；设计 7、I5_

- [ ] 6. 用户面 REST 与隧道接入口
  - `server/.../routes/mobile_phone_repo.py`：`/api/phone/*` 与
    `/api/sessions/{sid}/phones/*`（设计 8.2）
  - `server/.../_phone_tunnel.py`：找 default 沙盒 → 连 mobiled → 双向泵（设计 8.3）
  - `/api/mobile/hub` WS：设备鉴权、沙盒未运行的处理、剥掉前端 `token=` 查询参数
  - 注册到 `app.py`；确认不需要改 `ba/internal/server/server.go` 的路由表
  - 单测：401、404（跨用户）、沙盒未运行、hub 正常泵通（假 mobiled 服务）
  - _需求：需求 1.1–1.4、需求 4.1–4.3、需求 7.3–7.5；设计 3、8、I1、I6_

- [ ] 7. SDK 数据层与判定
  - `web/packages/agent-client/src/resources/phones.ts`：`PhoneDevice`、`phoneState`、
    `PhonesResource`（`whep` 用 `textFromInit`）
  - 从 `internal` 入口导出；`web/packages/agent-client/README.md` 补一段
  - 单测：判定表、各方法的路径与请求体
  - _需求：需求 4.1、4.4；设计 10.2_

- [ ] 8. 前端：添加手机、连接器分区、右侧手机面板
  - `SettingsDialog` 的 runtime tab 内新增「手机」区块：连接码、hub 地址、下载入口、设备列表
  - `ConnectorPhoneSection` + `PhonePickerPanel`（放在「连接电脑」下方），
    `ConnectorActions.onAddPhone`
  - `FileAreaTab` 加 `"phone"`、`TAB_META`、`tab-resolution` 的两个函数、
    `use-phone-available.ts`、`components/phone/PhoneMirror.tsx`，接进 `RightPanel`
  - `PhoneMirror` 的状态机（`idle/connecting/live/failed`）与「画面未变化」角标
  - 单测：tab-resolution、空状态引导、勾选调用、状态机渲染
  - **验证首屏**：手机面板必须动态加载，不得把 WebRTC 相关代码拉进首屏
  - _需求：需求 4、需求 5；设计 10.1、10.3_

- [ ] 9. 智能体上下文与 Skill
  - `host/.../prompting/builtin/connected_phones.py`（`form="diff"`, key `connected-phones`, order 361）
  - `ContextServices.connected_phones` + `runtime_services.py` 注入 +
    `deps.py::_connected_phones_diff`
  - `builtin/skills/sandbox-phone/SKILL.md`；`/usr/local/bin/phone-devices` 只读脚本
  - 单测：无手机时 Absent、内容不变时 `__UNCHANGED__`、Skill 字符数 < 20000
  - _需求：需求 6；设计 11_

- [ ] 10. 手机 App 与真实链路验收
  - `blade-mobile-connector`：连接码换密钥（`POST /api/phone/pair`）、上报 `ro.serialno`、
    前台服务 + 开机自启、WS 隧道（替代原型裸 TCP）
  - **真机验证（不可用 mock 替代）**：沙盒里 `adb devices` 看到设备、
    `adb shell echo` 往返、并发两条命令互不影响、右侧面板出帧、
    断开后 `adb devices` 不再出现、重连后不需重新勾选
  - 记录设计 4.2 的 `adb connect` 方向是否成立；若不成立，按设计 4.2 的退路重新评估
  - _需求：需求 2.1、2.5、需求 3.1–3.3、需求 5.1–5.4、需求 4.5_

## 未验证 / 后续（本期不做，写在这里备查）

| 项 | 现状与影响 | 处理 |
| --- | --- | --- |
| 跨公网 WebRTC | 容器内 host candidate 是内网 IP，公网浏览器连不上（设计 6.1） | 本期成功条件是 BA 与浏览器同网段；跨公网需要 ICE/TURN 或走 MJPEG 退路（设计 6.2） |
| `adb connect` 到 hub 端口 | 依赖「hub 端口 == 一个 adbd」这个前提，真机未验证 | 任务 10 里验证；不成立则按设计 4.2 的退路重新评估 |
| 触摸回传 | 本期只读预览 | 后续 |
| 多手机同时投屏 | 支持多设备在线，但画面跟一个当前设备 | 后续 |
| BSS `mobiled_host_port` | 外部仓库字段未就绪则无法定版 | 任务 1 的前置协调 |
