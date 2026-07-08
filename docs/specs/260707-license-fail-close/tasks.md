# License 默认 Fail-Close 改造 — 任务分解

- **Spec 编号**：260707-license-fail-close
- **版本**：v1.0
- 需求见 `requirements.md`，设计见 `design.md`。

## 阶段一：blade-agent（主改动）

### T1.1 `license_client.py` — unknown 翻转 + 会话宽限窗（D-01/D-02）
- [x] 缓存条目改为携带 `state`（区分 valid / 其它），供宽限判断。
- [x] `require_valid_license`：`valid → 放行`；`invalid → raise`；`unknown` → 查该 token 是否有未过期的 valid 缓存，有则宽限放行（记 warning），无则 `raise`。
- [x] `unknown` 不覆盖已有 valid 缓存条目（保住宽限凭据）。
- [x] 宽限上限 `min(token exp, 上次 valid + 300s)`，不引入新参数（沿用 `_MAX_CACHE_TTL`）。
- [x] 保留 `_CACHE_PRUNE_THRESHOLD` 过期清理。
- 覆盖 AC-3 / AC-8。

### T1.2 mock production 禁用（D-03）
- [x] `auth_setup.py`：`BLADE_ENV == "production"` 且 `config.oauth.mock` → 启动 `raise`，日志明确"production 禁止 mock"。
- [x] 非 production 保留 mock。
- 覆盖 AC-5。

### T1.3 启动期配置硬校验（D-04）
- [x] `init_auth` / app 构造期校验 `BLADE_OAUTH_URL`、`BLADE_AGENT_LICENSE_SERVICE_TOKEN` 非空，缺失即退出并指明缺哪个。
- 覆盖 AC-6。

### T1.4 ba 测试
- [x] 单测：valid/invalid/unknown 三态 × 有无宽限缓存 的判定矩阵。
- [x] 单测：mock production 启动失败；dev 保留。
- [x] 单测：配置缺失启动失败。
- [x] socketio 两处门（connect + `_license_ok`）宽限行为与 HTTP 一致（AC-9）。

## 阶段二：blade_hub（对称改造，D-05）

### T2.1 `blade_hub/auth/license.py` — 同 T1.1
- [x] 与 ba 对称改造 `require_valid_license` + 缓存宽限。

### T2.2 mock production 禁用 — 同 T1.2
- [x] `blade_hub/auth/setup.py`。

### T2.3 启动期硬校验 + 口径统一（D-04）
- [x] 校验 `license_url`（含 `bo_internal_url` 回退）与 `license_service_token` 非空。
- [x] 统一 `is_configured()` 判定口径与 ba 一致（ba 只看 base_url，bh 看两者——本 spec 统一为"URL/token 都必须有，缺则启动失败"，运行期不再靠 is_configured 静默 fail-open）。

### T2.4 bh 测试
- [x] 对齐 T1.4 的测试矩阵。

## 阶段三：blade-service-deployer（准入护栏，D-08）

### T3.1 准入校验 `mock: false`
- [x] `scripts/admission-static.py` 新增：`configs/oauth-ba.yaml.template`、`configs/oauth-bh.yaml.template`（+ windows 变体）的 `oauth.mock` 必须为 `false`，否则静态准入失败。
- [x] 确认 ba/bh compose 的 `BLADE_*_LICENSE_SERVICE_TOKEN` 为 `${...:?}` 必填、`BLADE_OAUTH_URL` 为写死常量或必填。

### T3.2 薄记录文档
- [x] 本仓 `docs/license-fail-close-admission.md`：说明这两条准入动因，反向链接本主 spec。

## 阶段四：联调与发布

### T4.1 端到端行为矩阵验证（design §9）
- [ ] 逐格验证 AC-1..AC-9，重点：bo 不可达新会话拒 / 在线会话宽限 / bos 始终可用。
### T4.2 发布同步
- [ ] ba/bh 发版；deployer 走 `/release-bump` 同步新版本 + T3.1 准入，一并开 PR。

## 阶段五：开发体验配套（改动 F / D-10，2026-07-08 增补）

### T5.1 dev_license_unlock 旁路模块（ba + bh 对称）
- [x] `services/dev_license_unlock.py`：三道互锁（模块存在 × 非 production × 密串哈希）。
- [x] `require_valid_license` 开头接入（四道门唯一咽喉）；模块缺席 ImportError → 恒 fail-close。
- [x] 两个 Dockerfile：COPY 后剔除 + 终态 import 断言（剔除回归 = 构建失败）。
- [x] dev.sh 改用 `BLADE_DEV_LICENSE_UNLOCK`（替代首版 19009 端口 stub），任意启动方式可用。
- [x] 测试：互锁逐条缺失 / 模块缺席（模拟镜像）/ production 拒活 / 缓存语义（real_license 真门）。
- [x] bh 侧对称落地（blade_hub 同名模块 + Dockerfile 剔除断言）。

## 不做（本期）
- bo 侧"旧镜像拒签"（绕过路径 #4）——二期评估（D-06）。
- bos 任何代码改动（D-07）。
