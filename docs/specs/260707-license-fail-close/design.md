# License 默认 Fail-Close 改造 — 设计文档

- **Spec 编号**：260707-license-fail-close
- **版本**：v1.0（决策点已定稿，见 §11）
- **创建日期**：2026-07-07
- **主改动仓**：blade-agent（本仓）
- **配套仓**：blade_hub（对称改造，见 §6）、blade-service-deployer（准入护栏，见 §7）、blade-oauth（无需改，见 §8）
- **关联**：blade-os `260609-license-to-oauth`（证书校验下沉到 bo）、`260525-license-app`
- **代码相邻**：`260707-auth-verify-cache`（同仓、同期）给 verify/provision 加了身份缓存，改到了 `auth_setup.py` / `socketio_handlers.py` —— 与本 spec 的 license 门在同一批文件。二者正交（见 §1.4），但合并/落地时会相邻，reviewer 需一并看。

> **基线**：本 spec 基于 blade-agent 当前 HEAD（v1.0.14 之后 +14 提交，含 `3a538d26` 鉴权验证缓存、`b5aa806b` 健康接口匿名）复核。结论：这两个改动均不改变本 spec 的 fail-open 缺口与改造点，详见 §1.4。

---

## 0. 背景与动机

### 0.1 现状：证书是硬的，但校验是可绕的

证书本身用 secp256k1 非对称签名，私钥不在盒子里，bo（`server/internal/pkg/license/verify.go`）只内嵌公钥验签——**伪造证书不可行**。但"要不要校验、信不信校验结果"这套策略全落在部署层和客户端的 fail-open 逻辑上，导致一个有 root、能编辑 compose 的对手可以在不碰任何私钥的前提下绕过 license。

已确认的四条绕过路径：

| # | 路径 | 根因 | 落点 |
|---|---|---|---|
| 1 | 改 ba/bh 的 `oauth_config.yaml` 设 `oauth.mock: true` | mock 模式短路真实鉴权，配置文件 bind mount 用户可控 | `auth_setup.py` / bh `auth/setup.py` |
| 2 | `BLADE_OAUTH_URL` 指向不可达 / 切断 ba→bo 网络 | bo 不可达 → `state=unknown` → **fail-open 放行** | `license_client.py::require_valid_license` |
| 3 | 不起 bo，或 license_url/token 留空 | `is_configured()` false → unknown → 放行 | 同上 |
| 4 | 换 ba ≤ v1.0.12 旧镜像 | 门在 v1.0.13 才复活，旧版本是死代码 | registry 侧 |

> 本 spec 假定用户**没有旧镜像、也不知道 mock 开关**的前提下，仍应保证默认 fail-close；同时也要把 mock 与旧镜像这两条路一并收敛，做到纵深防御。

### 0.2 目标

把默认策略从 fail-open 翻成 **fail-close**，同时不牺牲两个必须保住的可用性约束：

- **连不上 bo → 受控业务（blade-agent / 软件工厂 / blade-hub）不可用**；
- **证书校验不过 → 受控业务不可用**；
- **但 bos（证书管理入口）永远可登录、可进证书管理** —— 否则证书过期就无法自救；
- **bo 滚动重启 / 短暂抖动不应把在线用户全部踢下线** —— 这是 fail-open 当初存在的正当理由，翻成 fail-close 时必须用"会话宽限窗"补偿，否则会制造新的可用性事故。

### 0.3 非目标

- 不改证书签名算法、证书文件格式、设备指纹（bo 侧既有能力）。
- 不改 bos 受控与否的边界（bos 维持不受控）。
- 不追求防住"能改 ba 源码/自编译镜像"的对手——那已超出 license 软保护的能力边界；本 spec 的目标是把绕过成本从"改一个 yaml 字段"抬高到"改源码重新构建并绕过准入"。

---

## 1. 当前实现分析

### 1.1 信任链（三仓职责）

```
                        ┌──────────────── bo (blade-oauth, Go) ────────────────┐
                        │  证书真值持有者：license_service.go::Evaluate()       │
                        │   - 无证书 → state=invalid（硬拦）                     │
                        │   - deviceID 组件坏 → state=unknown（仅此一种）        │
                        │  新登录拦截已内建 OIDC：app.LicenseLocked →           │
                        │   ErrLicenseLocked → authorize/token/exchange 403     │
                        └───────────────▲───────────────────▲──────────────────┘
        /api/v1/license/validate 全局 state │                   │ OIDC（登录时已 fail-close）
                        │                   │                   │
        ┌───────────────┴──────┐   ┌────────┴─────────┐   ┌─────┴──────┐
        │  ba（业务门，本仓）   │   │ bh（业务门，孪生）│   │ bos（不受控）│
        │  deps_license.py     │   │ auth/license.py  │   │ 证书管理入口 │
        │  ★ unknown→放行       │   │ ★ unknown→放行    │   │ 永远可用     │
        └──────────────────────┘   └──────────────────┘   └────────────┘
```

关键结论：**"证书不过 → 新登录被拒"这条链，bo 侧已经是 fail-close 的**（`oauth_service.go` 的 `ErrLicenseLocked` 在 authorize/token/exchange 三处 403），且证书真值只在 bo、客户端改配置动不了它。真正的 fail-open 缺口只在 ba / bh 两个客户端对 `unknown` 的处理，以及 mock 模式这个短路开关。

### 1.2 ba 侧现状（`server/src/blade_agent/services/license_client.py`）

- 三态 `valid | invalid | unknown`；`require_valid_license`：`unknown → return`（放行），`invalid → raise`。
- `unknown` 的来源：httpx 网络错误、HTTP 5xx、`is_configured()` 为 false（base_url 空）。
- 挂载点（当前 HEAD 已确认）：HTTP 走 `authenticate_request` 的两个返回点（API key 路径 + cookie/header/query-token 路径）；长连走 `socketio_handlers.py::connect`，**外加新增的 `_license_ok`（状态变更事件复查，`3a538d26` 之后新增的第二处 socket 门）**。共四处调用同一 `require_valid_license`，覆盖完整。
- 缓存：key = 登录 token，TTL = token 剩余有效期（封顶 300s）；`unknown` 不缓存。
- mock 模式：`auth_setup.py` `is_mock_mode = config.oauth.mock`，来自 `oauth_config.yaml`。

### 1.4 与 `260707-auth-verify-cache`（身份缓存）的正交性 —— 复核结论

同期的 `3a538d26` 给 `get_auth().verify/provision` 加了 stale-while-revalidate 身份缓存（`verify_and_provision_cached`，用于 API key 中间件与 socketio 鉴权），并可通过 `BLADE_AUTH_VERIFY_CACHE_*` 调 fresh(60s)/stale(120s) 窗口。**它缓存的是身份（user/claims），不是 license 校验结果。** 复核当前 HEAD 代码确认：

- HTTP 路径 `authenticate_request` 走 `sdk_authenticate_request`，**未接入**身份缓存；两处 `enforce_license` 原样独立调用（line ~328 / ~354）。
- socketio 路径身份解析改用 `verify_and_provision_cached`，但 `require_valid_license` 仍在其**之后独立调用**（connect line ~361；`_license_ok` line ~454），未被身份缓存短路。

即 license 门与身份缓存是两条正交路径，身份缓存不会绕过 license。**本 spec 的 fail-open 缺口（`unknown → 放行`）与三条改动点不受影响。** 唯一的协同约束见 §3.4。

`b5aa806b`（`/api/health/runtime`、`/api/health/docker-client-stats` 改匿名）仅涉及进程级观测指标，不构成业务能力豁免，非 license 绕过面，本 spec 不处理。

### 1.3 bh 侧现状（`blade_hub/auth/license.py`）

与 ba **孪生**：同三态、同缓存、`require_valid_license` 同样 `unknown → 放行`。挂在 `auth/deps.py::_resolve_current_user` 单一入口，全覆盖。两点差异需在改造中统一：

1. bh 的 `is_configured()` 要求 **base_url 和 service_token 都非空**（ba 只看 base_url）——bh 少配 token 会静默 fail-open。
2. bh 也有 mock 模式（`oauth.mock`）。

---

## 2. 设计概览

三条改动，ba 与 bh 对称落地，deployer 加准入护栏兜底：

| 改动 | 堵住的绕过路径 | 仓 |
|---|---|---|
| **A. `unknown` 语义翻转 + 会话宽限窗** | #2、#3（运行期不可达 / 未配置） | ba + bh |
| **B. mock 模式 production 禁用** | #1 | ba + bh |
| **C. 启动期配置硬校验** | #3（留空 URL/token） | ba + bh |
| **D. 准入校验 `mock:false` + env 护栏** | #1、#3 交付物层面兜底 | deployer |
| **E. 旧镜像策略**（可选增强） | #4 | registry / bo |

---

## 3. 改动 A：`unknown` 语义翻转 + 会话宽限窗（核心）

### 3.1 问题

直接把 `unknown → 放行` 改成 `unknown → 拒`，会让 bo 每次重启/网络抖动把**全部在线用户**打成 403，制造可用性事故。需要区分"新会话"与"已建立会话"。

### 3.2 三态新语义

| state | 含义 | 新策略 |
|---|---|---|
| `valid` | 证书有效 | 放行，并缓存到 token exp（封顶 300s） |
| `invalid` | 证书无效/未上传/鉴权失败（401/403）/4xx | **拒**（不变） |
| `unknown` | bo 不可达 / 5xx / 未配置 | **默认拒**；仅当该会话此前拿到过 `valid` 缓存且未过期时，沿用缓存放行（宽限） |

### 3.3 宽限窗机制

宽限的载体就是现有的按-token 缓存，语义从"缓存命中直接返回"细化为"unknown 时回退查缓存"：

```
require_valid_license(token):
    result = _validate_cached(token)          # 命中未过期的 valid 缓存则直接返回 valid
    if result.state == "valid":     return    # 放行
    if result.state == "invalid":   raise      # 拒
    # state == unknown（bo 不可达/未配置）：
    grace = _cache.get(token)                  # 该会话最后一次成功校验
    if grace and grace.state == "valid" and grace.expiry > now:
        log.warning("license unknown, session grace until %s", grace.expiry)
        return                                  # 宽限放行（已在线会话，bo 抖动不踢人）
    raise LicenseCheckFailed("证书服务不可达，且无有效宽限")   # 新会话 / 宽限已过 → 拒
```

要点：

- **新会话**（缓存里没有该 token 的 valid 记录）遇到 unknown → **直接拒**。攻击者切断 bo 后开的任何新会话都进不来。
- **已在线会话**：最后一次 valid 缓存宽限到 `min(token exp, 上次 valid 时间 + 300s)`。bo 短抖动内在线用户无感；bo 长时间不可达则宽限到期后逐个被拦。
- **宽限只延续既有的 valid**，不会把 unknown 升格成 valid，也不会给从没 valid 过的会话开口子。

### 3.4 缓存改造细节

- `unknown` 仍**不覆盖**已有的 valid 缓存条目（否则一次抖动会抹掉宽限凭据）。
- 缓存条目要存 `state`（现在只隐含 valid），以便宽限判断。
- 保留现有的 `_CACHE_PRUNE_THRESHOLD` 过期清理，避免轮换 token 堆积。
- `socketio` 长连的两处门——connect 与新增的 `_license_ok`（状态变更事件复查，`auth_token` 存在 session 里）——都复用同一 `require_valid_license`，宽限逻辑自动对两处生效。

### 3.6 与身份缓存的 TTL 隔离（协同约束）

license 门的缓存/宽限窗**独立于** `260707-auth-verify-cache` 的身份缓存，两套 TTL 不得相互复用或耦合：

- license 宽限窗计时用 license 自己的缓存（key=token，锚 token exp / 封顶 300s 或独立的 `LICENSE_GRACE_SECONDS`，见 §11），**不读** `BLADE_AUTH_VERIFY_CACHE_*`。
- 反向也成立：身份缓存的 stale 窗（默认 120s）在 bo 不可达时会用旧身份放行——这只影响"你是谁"，不影响"证书过不过"。license 门仍会对该请求独立判定，unknown 时按 §3.3 走宽限或拒。
- 一个易错点：不要图省事把 license 的 unknown 结果塞进身份缓存条目搭车，那会让两个本应独立过期的判定纠缠在一起，制造"身份还在 fresh、license 早该复查"的错配。

### 3.5 边界

- **bo 返回 5xx**：归 unknown，走宽限（bo 自身故障，不应无宽限踢人）。
- **bo 返回 401/403**（service token 错）：归 **invalid → 拒**。这是配置错误，不是可用性问题，应当暴露而非 fail-open。（现状已如此，保持。）
- **进程刚启动、缓存空、bo 恰好不可达**：无宽限凭据 → 全部新会话被拒。这是正确的 fail-close 行为；配合改动 C，若配置本身缺失则进程直接不启动，运维能第一时间发现。

---

## 4. 改动 B：mock 模式 production 禁用

### 4.1 ba

`auth_setup.py` 构造 provisioner 时读 `config.oauth.mock`。改为：当 `BLADE_ENV == "production"`（compose 已注入 `BLADE_ENV=production`）时，若 `oauth.mock` 为 true，**启动即 `raise`（进程退出）**，而非静默进入 mock。日志明确提示"production 禁止 mock 模式"。

- 保留本地/dev（`BLADE_ENV != production`）的 mock 能力不变，不影响开发体验。
- 效果：绕过路径 #1 在生产镜像里失效——改 yaml 设 mock:true 会让 ba 起不来，而不是偷偷放行。

### 4.2 bh

同样处理 `blade_hub/auth/setup.py` 的 `config.oauth.mock`。

### 4.3 为什么不直接删 mock

mock 是 `blade deploy` 等本地无 bo 场景的合法需求，删掉会破坏开发链路。用 `BLADE_ENV` 门控即可：生产禁用、开发保留。

---

## 5. 改动 C：启动期配置硬校验

### 5.1 ba

进程启动时（`init_auth` 或 app 构造期）校验 license 门配置完整性：

- `BLADE_OAUTH_URL` 非空；
- `BLADE_AGENT_LICENSE_SERVICE_TOKEN` 非空。

任一缺失 → **启动失败退出**，日志指明缺哪个 env。这把"留空 URL/token 让 `is_configured()` 返回 false → unknown → 放行"（绕过路径 #3）从运行期静默放行提前成启动期硬失败。

> 注意与改动 A 的关系：改动 A 已让运行期的 unknown 对新会话 fail-close；改动 C 是更早的一道，确保**配置缺失**这种确定性错误在启动期就被发现，而不是等第一个请求才 403。两者叠加是纵深防御。

### 5.2 bh

同样在 bh 启动期校验 `license_url`（或其回退 `bo_internal_url`）与 `license_service_token` 非空。顺带统一 §1.3 的差异：bh 的 `is_configured()` 与 ba 保持一致的判定口径。

### 5.3 与 bos 可用性的关系

改动 C 只作用于 ba/bh（受控业务）。bos 不引入此校验——bos 必须在任何情况下可启动、可登录、可上传证书。这是 fail-close 与"保留恢复入口"之间的关键分界：**受控业务 fail-close，恢复入口 fail-open**。

---

## 6. 配套仓：blade_hub（对称改造）

bh 的改动是 ba 的镜像，逐条对应：

| ba 改动 | bh 对应 |
|---|---|
| A. `license_client.py` unknown 翻转 + 宽限 | `blade_hub/auth/license.py` 同款改造 |
| B. mock production 禁用 | `blade_hub/auth/setup.py` |
| C. 启动期配置硬校验 | bh 启动期，统一 `is_configured()` 口径 |

bh 与 ba 共用 `BLADE_LICENSE_AGENT_KEY`（deployer 侧 `BLADE_HUB_LICENSE_SERVICE_TOKEN=${BLADE_LICENSE_AGENT_KEY}`），license_url 留空回退 `BO_INTERNAL_URL`。改造后要确认这条回退在"URL 非空"的启动校验下仍成立（回退值也算已配置）。

> 决策：bh 的改造并入本 spec 而非单开，因为它与 ba 是同一行为契约的对称落地，分开写两份 fail-close spec 容易日后漂移。

---

## 7. 配套仓：blade-service-deployer（准入护栏）

交付物层面兜底，防止打包/配置阶段把绕过开关带进产物：

1. **`scripts/admission-static.py` 新增校验**：`configs/oauth-ba.yaml.template`、`configs/oauth-bh.yaml.template`（及 windows 变体）的 `oauth.mock` 必须为 `false`。混入 `mock: true` 时静态准入直接失败。
2. **env 护栏确认**：ba/bh compose 的 `BLADE_*_LICENSE_SERVICE_TOKEN` 已是 `${...:?}` 必填守卫（现状如此，保持）；确认 `BLADE_OAUTH_URL` 为写死常量或必填，不给留空的机会。
3. **本仓落一条薄记录** `docs/license-fail-close-admission.md`，说明这两条准入的动因，反向链接本主 spec。deployer 不承载完整设计。

---

## 8. blade-oauth：无需改动

bo 侧对新登录的拦截已是 fail-close（`ErrLicenseLocked` 在 authorize/token/exchange 三处 403），证书真值 `Evaluate()` 无证书即 `invalid`，均不可从部署层绕过。本 spec 不改 bo。

**可选增强（改动 E，另议）**：bo 可校验 ba/bh 在 validate 请求里上报的版本号，低于门槛（license 门复活前的版本）的拒绝签票，以堵死"换旧镜像"（绕过路径 #4）。这需要 ba/bh 上报版本 + bo 侧策略，涉及面较大，建议本 spec 先不含，待第一阶段落地后单独评估。离线环境本就只带 manifest 指定镜像，#4 天然缓解。

---

## 9. 行为矩阵（改造后）

| 场景 | ba/bh（受控业务） | bos（恢复入口） |
|---|---|---|
| 证书有效 | 可用 | 可用 |
| 证书无效/过期，新登录 | bo 拒发 token（已 fail-close） | 可用 |
| 证书无效，已有 token 期内 | 校验 invalid → 403 | 可用 |
| bo 不可达，新会话 | **拒**（改动 A） | 可用（不依赖 bo 做业务门） |
| bo 不可达，已在线会话 | 宽限窗内可用，过期后拒（改动 A） | 可用 |
| license_url/token 未配置 | **启动失败**（改动 C） | 可用 |
| oauth_config 设 mock:true（production） | **启动失败**（改动 B）+ 准入拦截（改动 D） | — |
| 换旧 ba/bh 镜像 | 门不存在 → 可绕（改动 E 待议；离线天然缓解） | — |

---

## 10. 风险与取舍

- **可用性风险**：fail-close 把"bo 故障"从"静默降级可用"变成"受控业务不可用"。宽限窗（改动 A）把这个影响限制在"bo 不可达且用户是新会话"这一窄面；已在线用户有 300s（可调）缓冲。**宽限窗时长是一个需要 review 拍板的参数**——太短则 bo 抖动踢人，太长则证书过期后拖尾放行。
- **运维可见性**：改动 C 让配置错误在启动期暴露，比运行期 403 更易排查，是正向收益。
- **纵深而非绝对**：本 spec 抬高绕过成本到"改源码 + 绕准入"，不声称防住能自编译镜像的对手。这是 license 软保护的固有边界，已在 §0.3 声明。

---

## 11. 决策点（已定稿 2026-07-07）

1. **宽限窗时长**：✅ **沿用现有 300s 封顶**，不引入独立 `LICENSE_GRACE_SECONDS`。宽限只在 bo 不可达时对已 valid 会话生效，锚定 `min(token exp, 上次 valid + 300s)`。§3.3 / §3.6 按此实现。
2. **bh 并入本 spec**：✅ **并入**。bh 与 ba 是同一行为契约的对称落地，改动逐条对应（§6），不单开 spec。
3. **改动 E（旧镜像拒签）**：✅ **本期不纳入**，留待二期单独评估。离线环境只带 manifest 指定镜像，绕过路径 #4 天然缓解；本期 §8 的 bo 改动为零。
4. **bos 边界**：✅ **不改，永久不受控**。bos 始终可访问、可登录、可进证书管理（证书恢复的唯一自救通道）。受控业务能力的拦截完全由 ba / bh 各自的业务门承担——bos 桌面上跳去 ba/bh/软件工厂的入口只是导航，打开后由目标服务自己的门拦，不构成 bos 侧的业务豁免。

> 定稿后本 spec 进入实施：requirements.md / tasks.md 已随此版落地。
