# License 默认 Fail-Close 改造 — 设计文档

- **Spec 编号**：260707-license-fail-close
- **版本**：v1.1（v1.0 决策点见 §11；v1.1 于 2026-07-08 增补改动 F 开发环境旁路，见 §5A 与 §11.5）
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

把默认策略从 fail-open 翻成 **fail-close**，同时不牺牲两个必须保住的可用性约束、以及一个开发体验约束：

- **连不上 bo → 受控业务（blade-agent / 软件工厂 / blade-hub）不可用**；
- **证书校验不过 → 受控业务不可用**；
- **但 bos（证书管理入口）永远可登录、可进证书管理** —— 否则证书过期就无法自救；
- **bo 滚动重启 / 短暂抖动不应把在线用户全部踢下线** —— 这是 fail-open 当初存在的正当理由，翻成 fail-close 时必须用"会话宽限窗"补偿，否则会制造新的可用性事故；
- **开发环境单独起 ba/bh（无 bo）仍要能调试** —— fail-close 后 license 门对 unknown 默认拒、mock 身份也不豁免，会把每个本地调试请求打成 403。必须提供一个**仅在源码环境生效、不进镜像、不扩大生产绕过面**的旁路（改动 F，§5A）。

### 0.3 非目标

- 不改证书签名算法、证书文件格式、设备指纹（bo 侧既有能力）。
- 不改 bos 受控与否的边界（bos 维持不受控）。
- 不追求防住"能改 ba 源码/自编译镜像"的对手——那已超出 license 软保护的能力边界；本 spec 的目标是把绕过成本从"改一个 yaml 字段"抬高到"改源码重新构建并绕过准入"。
- **开发旁路（改动 F）不追求对"能拿到源码的人"保密**——它的安全性不建立在"用户不知道这个配置"上，而建立在"交付镜像里根本没有这段代码路径"上（§5A.3）。保密只是锦上添花的第四层，不是防线本身。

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
- 挂载点（当前 HEAD 已确认）：HTTP 走 `authenticate_request` 的两个返回点（API key 路径 + cookie/header/query-token 路径）；长连走 `socketio_handlers.py::connect`，**外加新增的 `_license_ok`（状态变更事件复查，`3a538d26` 之后新增的第二处 socket 门）**。共四处调用同一 `require_valid_license`，覆盖完整——**这四处汇聚到一个方法的事实是改动 A 与改动 F 的共同接入前提**（改一处即覆盖全部四道门）。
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

三条核心改动，ba 与 bh 对称落地，deployer 加准入护栏兜底，外加一条开发体验配套：

| 改动 | 堵住的绕过路径 / 解决的问题 | 仓 |
|---|---|---|
| **A. `unknown` 语义翻转 + 会话宽限窗** | #2、#3（运行期不可达 / 未配置） | ba + bh |
| **B. mock 模式 production 禁用** | #1 | ba + bh |
| **C. 启动期配置硬校验** | #3（留空 URL/token） | ba + bh |
| **D. 准入校验 `mock:false` + env 护栏** | #1、#3 交付物层面兜底 | deployer |
| **E. 旧镜像策略**（可选增强） | #4 | registry / bo |
| **F. 开发环境旁路**（配套） | 解决 fail-close 后单独起 ba/bh 调试被 403；**不新增生产绕过面** | ba + bh |

> 改动 A/B/C 是"收紧"，D 是"交付物兜底"，F 是"在收紧后把开发口子以受控方式补回来"。F 与 A/B/C 不冲突：它在源码环境放行、在镜像环境根本不存在，因此不削弱生产 fail-close。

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
    if _dev_unlocked():             return    # 改动 F：源码环境专属旁路（镜像中此分支恒 False）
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
- `_dev_unlocked()` 位于方法最前（先于任何回源/缓存判定），因为它的语义是"整个门在开发环境不生效"，而非某一态的例外。它在镜像里恒为 False（§5A.3），故对生产无影响。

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

> 注意：mock 模式解决的是"没有真 bo 时如何拿到身份"，它**不**豁免 license 门——mock 身份走到 `require_valid_license` 仍会因 unknown 被 fail-close 拒。开发环境单独起 ba 的完整可用性由改动 F 补齐，二者配合（mock 给身份、F 放行 license 门）。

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

## 5A. 改动 F：开发环境旁路（`dev_license_unlock`）

### 5A.1 问题

改动 A/B/C 落地后，开发者在本地**单独起 ba 或 bh（没有 bo）** 调试时：进程能启动（改动 C 的守卫只在 `BLADE_ENV=production` 生效），mock 模式也能拿到身份（改动 B 只在 production 禁 mock），但 license 门对 `unknown` 默认拒——登录后**每一个已认证请求都被打成 403**，前端全线不可用。这是 fail-close 的正确行为，但让本地开发无法进行。

一个直觉方案是"本地起个假 bo/stub 应答 valid"。但那强依赖某一种启动脚本（如 dev.sh 拉起的 stub 端口），换 `start_server.sh` 或 IDE 直接跑 uvicorn 就失效。需要一个**与启动方式无关**、且**绝不削弱生产 fail-close**的旁路。

### 5A.2 方案：源码专属旁路模块 + 三道互锁

新增 `server/src/blade_agent/services/dev_license_unlock.py`（bh 侧对称）。`require_valid_license` 在最前调用 `_dev_unlocked()`，返回 True 即放行。旁路激活需**三道条件同时满足**：

| # | 条件 | 目的 | 失守后果 |
|---|---|---|---|
| 1 | **模块可 import**（`dev_license_unlock` 存在） | 只在源码环境成立——镜像构建时该文件被剔除（§5A.3） | 模块缺席 → `ImportError` → `_dev_unlocked()` 恒 False → fail-close 不变 |
| 2 | **`BLADE_ENV != production`** | 与改动 B/C 守卫同口径；deployer 侧 compose 已钉死 `BLADE_ENV=production` 并入准入校验 | production 下即使模块和密串都在也拒活 |
| 3 | **`BLADE_DEV_LICENSE_UNLOCK` 验签通过且未过期** | 密串 = license_server 私钥签名的 `{exp}` payload（`bdlu2.<payload>.<sig>`）；模块内置**公钥**验签 + 查 exp。避免误设/伪造/过期放行 | 无 env / 验签失败 / 已过期 → 不激活。密串由 license_server superadmin 签发，见 `license_server/docs/specs/dev-unlock-passphrase-signer` |

接入点是 `require_valid_license` 开头——§1.2 已述四道门（HTTP×2 + socketio×2）汇聚于此，改一处即全覆盖。判定结果进程内缓存一次，首次激活记 warning（日志留痕，运维/开发都能看到"旁路已生效"）。

### 5A.3 为什么不进镜像——这是安全性的根基，不是密串

旁路的安全性**不建立在"用户不知道密串"上**，而建立在"交付镜像里根本没有这段代码路径"上：

- 两个 Dockerfile（`cicd/Dockerfile`、`cicd/Dockerfile.release`）在 `COPY server` 之后**立即 `rm` 掉 `dev_license_unlock.py`**；
- 原生扩展构建器把 `dev_license_unlock.py` 作为开发专属模块显式排除，确保 runner 预编译不会在 Docker 剔除源码前把它转换成仍可导入的 `.so`；Docker 内编译仍在剔除源码之后执行。
- 并在**最终镜像阶段加断言**：源文件必须不存在，且 `import blade_agent.services.dev_license_unlock` 必须失败——**剔除逻辑一旦回归（漏删 / 模块改名换路径），构建直接失败**，不依赖任何人记得这件事。断言前先做一次 sanity import（`import license_client` 必须成功），防止 python 环境本身坏掉时负断言假性通过。
- 密串是 license_server 私钥**签名**的串（自带过期时间），模块只内置**公钥**——泄漏公钥/源码/镜像也伪造不了密串、改不了过期时间（改任何字节验签即失败）。私钥只在 license_server，签发经 superadmin 专用页（见 `license_server/docs/specs/dev-unlock-passphrase-signer`）。明文密串由开发者放本地 `.env`（gitignore）。

三层独立成立：镜像无代码路径（第 1 道恒失守）、production 拒活（第 2 道）、无明文可用（第 3 道）。即使前两层同时意外失效（模块泄漏进镜像 + 非 production），镜像里也没有明文来通过第 3 道。**"用户不知道这个配置项"只是第四层锦上添花，不是防线本身**——符合 §0.3 的非目标声明。

### 5A.4 与绕过路径的关系

改动 F 不新增任何生产绕过面：它面向的是"能拿到源码的开发者"，而这类对手本就在 §0.3 声明的能力边界之外（能改源码/自编译镜像者，license 软保护无论如何防不住）。相比之下它比"手工注释掉 license 门再自编译"更可控——旁路有 production 硬拒 + 构建期剔除断言，不会被误带进交付物。

### 5A.5 bh 对称

bh 侧同款：`blade_hub` 内对应模块 + `require_valid_license` 接入 + bh 的 Dockerfile 剔除与断言。dev 脚本 export 同一 `BLADE_DEV_LICENSE_UNLOCK`。

---

## 6. 配套仓：blade_hub（对称改造）

bh 的改动是 ba 的镜像，逐条对应：

| ba 改动 | bh 对应 |
|---|---|
| A. `license_client.py` unknown 翻转 + 宽限 | `blade_hub/auth/license.py` 同款改造 |
| B. mock production 禁用 | `blade_hub/auth/setup.py` |
| C. 启动期配置硬校验 | bh 启动期，统一 `is_configured()` 口径 |
| F. 开发环境旁路 | bh 内 `dev_license_unlock` 对称模块 + Dockerfile 剔除断言（§5A.5） |

bh 与 ba 共用 `BLADE_LICENSE_AGENT_KEY`（deployer 侧 `BLADE_HUB_LICENSE_SERVICE_TOKEN=${BLADE_LICENSE_AGENT_KEY}`），license_url 留空回退 `BO_INTERNAL_URL`。改造后要确认这条回退在"URL 非空"的启动校验下仍成立（回退值也算已配置）。

> 决策：bh 的改造并入本 spec 而非单开，因为它与 ba 是同一行为契约的对称落地，分开写两份 fail-close spec 容易日后漂移。

---

## 7. 配套仓：blade-service-deployer（准入护栏）

交付物层面兜底，防止打包/配置阶段把绕过开关带进产物：

1. **`scripts/admission-static.py` 新增校验**：`configs/oauth-ba.yaml.template`、`configs/oauth-bh.yaml.template`（及 windows 变体）的 `oauth.mock` 必须为 `false`。混入 `mock: true` 时静态准入直接失败。
2. **env 护栏确认**：ba/bh compose 的 `BLADE_*_LICENSE_SERVICE_TOKEN` 已是 `${...:?}` 必填守卫（现状如此，保持）；确认 `BLADE_OAUTH_URL` 为写死常量或必填，不给留空的机会。`BLADE_ENV=production` 钉死并入 `LICENSE_REQUIRED`——它同时是改动 B/C 守卫与改动 F 旁路拒活（§5A.2 第 2 道）的触发条件，删掉即两者一起失效。
3. **本仓落一条薄记录** `docs/license-fail-close-admission.md`，说明这两条准入的动因，反向链接本主 spec。deployer 不承载完整设计。

> 改动 F 在 deployer 侧无需额外校验：旁路代码根本不在镜像里，准入面对的交付物天然无此路径。deployer 的责任止于钉死 `BLADE_ENV=production`（已覆盖）。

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
| **源码开发环境**（非 production）+ 正确密串 | **旁路放行**（改动 F），可无 bo 调试 | 可用 |
| **交付镜像**里设 `BLADE_DEV_LICENSE_UNLOCK`（任意值） | **无效**——镜像无旁路代码路径（§5A.3），仍 fail-close | — |

---

## 10. 风险与取舍

- **可用性风险**：fail-close 把"bo 故障"从"静默降级可用"变成"受控业务不可用"。宽限窗（改动 A）把这个影响限制在"bo 不可达且用户是新会话"这一窄面；已在线用户有 300s（可调）缓冲。**宽限窗时长是一个需要 review 拍板的参数**——太短则 bo 抖动踢人，太长则证书过期后拖尾放行。
- **运维可见性**：改动 C 让配置错误在启动期暴露，比运行期 403 更易排查，是正向收益。
- **开发旁路不扩大生产攻击面**：改动 F 的三道互锁彼此独立（镜像剔除 + 构建期断言 / production 硬拒 / 私钥签名密串+内置公钥验签，过期即失效）。最坏情况——剔除回归——被构建期断言直接拦成构建失败；退一步即便断言也失效，production 拒活与"镜像无明文"两道仍在。它面向的对手（能拿源码者）本就在 §0.3 边界之外，且比"自己注释掉门再编译"更受控。**风险敞口不大于现状，收益是开发体验回归。**
- **纵深而非绝对**：本 spec 抬高绕过成本到"改源码 + 绕准入"，不声称防住能自编译镜像的对手。这是 license 软保护的固有边界，已在 §0.3 声明。

---

## 11. 决策点（v1.0 定稿 2026-07-07，v1.1 增补 2026-07-08）

1. **宽限窗时长**：✅ **沿用现有 300s 封顶**，不引入独立 `LICENSE_GRACE_SECONDS`。宽限只在 bo 不可达时对已 valid 会话生效，锚定 `min(token exp, 上次 valid + 300s)`。§3.3 / §3.6 按此实现。
2. **bh 并入本 spec**：✅ **并入**。bh 与 ba 是同一行为契约的对称落地，改动逐条对应（§6），不单开 spec。
3. **改动 E（旧镜像拒签）**：✅ **本期不纳入**，留待二期单独评估。离线环境只带 manifest 指定镜像，绕过路径 #4 天然缓解；本期 §8 的 bo 改动为零。
4. **bos 边界**：✅ **不改，永久不受控**。bos 始终可访问、可登录、可进证书管理（证书恢复的唯一自救通道）。受控业务能力的拦截完全由 ba / bh 各自的业务门承担——bos 桌面上跳去 ba/bh/软件工厂的入口只是导航，打开后由目标服务自己的门拦，不构成 bos 侧的业务豁免。
5. **改动 F 开发旁路（D-10，2026-07-08 增补）**：✅ **采用源码专属模块 + 三道互锁**，替代首版 dev.sh 端口 stub（首版强依赖单一启动方式）。安全根基是"不进镜像 + 构建期断言"，非密串保密（§5A.3）；密串与 production 拒活为附加层。deployer 侧无需新增校验，钉死 `BLADE_ENV=production` 已覆盖。

> 定稿后本 spec 进入实施：requirements.md / tasks.md 已随此版落地（改动 F 见 tasks 阶段五）。
