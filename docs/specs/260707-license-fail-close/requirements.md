# License 默认 Fail-Close 改造 — 需求文档

- **Spec 编号**：260707-license-fail-close
- **版本**：v1.0（决策点已定稿）
- **创建日期**：2026-07-07
- 详细设计见同目录 `design.md`。

## 背景

license 证书本身用 secp256k1 非对称签名，私钥不在盒子里，bo 只内嵌公钥验签——伪造证书不可行。但"要不要校验、信不信校验结果"这套策略落在部署层与客户端的 fail-open 逻辑上，导致有 root、能改 compose 的对手可以在不碰私钥的前提下绕过 license。已确认四条绕过路径（design §0.1）：

1. 改 ba/bh 的 `oauth_config.yaml` 设 `oauth.mock: true`（mock 短路真实鉴权）。
2. `BLADE_OAUTH_URL` 指向不可达 → bo 不可达 → `unknown` → **fail-open 放行**。
3. 不起 bo 或 license_url/token 留空 → `is_configured()` false → 放行。
4. 换 ba/bh ≤ 门复活前的旧镜像（门是死代码）。

其中 bo 侧对**新登录**的拦截已是 fail-close（`ErrLicenseLocked` 在 authorize/token/exchange 三处 403，不可从部署层绕过）。缺口只在 ba / bh 两个客户端对 `unknown` 的处理，以及 mock 短路开关。

## 目标

把默认策略从 fail-open 翻成 fail-close，同时守住两个可用性约束：

- 连不上 bo → 受控业务（blade-agent / 软件工厂 / blade-hub）不可用；
- 证书校验不过 → 受控业务不可用；
- **但 bos（证书管理入口）永远可登录、可进证书管理**（唯一自救通道）；
- bo 滚动重启 / 短暂抖动不把在线用户全部踢下线（用会话宽限窗补偿）。

## 关键决策（定稿）

- **D-01 `unknown` 语义翻转**：`require_valid_license` 遇 `unknown`（bo 不可达 / 5xx / 未配置）默认**拒**，不再放行。ba 与 bh 对称。
- **D-02 会话宽限窗**：仅对**已建立且此前拿到过 valid** 的会话，在 `unknown` 时沿用 valid 缓存放行，锚定 `min(token exp, 上次 valid + 300s)`。新会话遇 unknown 直接拒。**沿用现有 300s 封顶，不引入独立参数**。
- **D-03 mock 模式 production 禁用**：`BLADE_ENV == production` 且 `oauth.mock == true` → 启动即失败退出。dev/local（非 production）保留 mock。ba 与 bh 对称。
- **D-04 启动期配置硬校验**：ba/bh 启动时校验 license URL 与 service token 非空（含 bh 的 `bo_internal_url` 回退），缺失即启动失败退出。统一 bh 与 ba 的 `is_configured()` 判定口径。
- **D-05 bh 并入本 spec**：bh 改动与 ba 逐条对称（design §6），不单开 spec。
- **D-06 bo 本期零改动**：新登录拦截已 fail-close。"旧镜像拒签"（绕过路径 #4）本期不纳入，留待二期。
- **D-07 bos 永久不受控**：始终可访问、可登录、可进证书管理。受控业务拦截完全由 ba/bh 业务门承担；bos 桌面跳去 ba/bh 的入口只是导航，由目标服务自己的门拦。bos 无代码改动。
- **D-08 准入护栏（deployer）**：`admission-static.py` 新增校验 ba/bh 的 oauth 配置 `mock` 必须为 `false`；确认 license URL/token 为必填守卫。防止交付物混入绕过开关。
- **D-10 开发环境旁路（改动 F，2026-07-08 增补）**：源码专属模块 `dev_license_unlock`（镜像构建剔除 + 终态 import 断言）+ `BLADE_ENV != production` + 密串哈希匹配，三道互锁旁路 license 门，解决 fail-close 后单独起 ba/bh 调试的 403。安全根基是"不进镜像"而非密串保密，不构成生产绕过面（design §5A）。
- **D-09 license 门与身份缓存 TTL 隔离**：本 spec 的 license 宽限窗独立于同期 `260707-auth-verify-cache` 的身份缓存 TTL（`BLADE_AUTH_VERIFY_CACHE_*`），二者不复用、不耦合（design §3.6）。

## 验收标准

- **AC-1**：证书有效时，ba/bh/软件工厂正常可用；bos 正常可用。
- **AC-2**：证书 invalid/未上传时，bo 拒发新登录 token（既有行为）；已有 token 期内访问 ba/bh 被 403。
- **AC-3**：bo 不可达时，**新会话**访问 ba/bh 被拒（403 / socket 拒绝）；**已在线会话**在宽限窗（≤300s，且不超过 token exp）内仍可用，窗后被拒。
- **AC-4**：bos 在上述所有 bo 不可达 / 证书无效场景下**仍可登录、可进证书管理、可上传证书**。
- **AC-5**：`BLADE_ENV=production` 下 `oauth.mock: true` 使 ba/bh **启动失败**（非静默放行）。
- **AC-6**：license URL 或 service token 缺失时 ba/bh **启动失败**并明确日志，而非运行期静默 fail-open。
- **AC-7**：deployer 静态准入对含 `mock: true` 的 ba/bh oauth 配置**失败**。
- **AC-8**：bo 短抖动（重启 <300s）期间，已在线用户无感知（宽限窗生效），不产生 403 风暴。
- **AC-9**：socketio 两处门（connect + `_license_ok` 状态复查）在上述场景下行为与 HTTP 路径一致。
