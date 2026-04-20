# 跨 app 单点登录（IP 同宿主 + 多端口方案）

## 背景

`blade-agent`（:8020）、`skill_registry`（:8010）、`casdoor`（:8000）部署在同一台宿主机的不同端口上。目前三者各自独立维护登录态：

- `blade-agent` 和 `skill_registry` 登录成功后把 HS256 JWT 存 `localStorage`，后端只认 `Authorization: Bearer`
- 每个前端是独立 origin（port 不同），`localStorage` 不共享 → 用户必须在每个 app 各自点一次登录

目标：在其中一个 app 登录后，打开另一个 app 时自动识别为已登录，不再跳 Casdoor，也不显示该 app 的登录页。

## 关键决策

- **D-01 共享媒介用 Cookie**：Cookie 按 host 匹配，不按 port 隔离（RFC 6265）。三个 app 同 host 不同 port，天然跨 port 共享。无须子域、无须跨域 postMessage、无须 Casdoor `prompt=none`
- **D-02 Cookie 只签发一次，名为 `blade_token`**：值是 HS256 本地 JWT（复用现有格式），不签发 Casdoor id_token（避开 JWKS 复杂度）
- **D-03 Cookie 不设 `Domain` 属性**（host-only cookie）。避免 IP 作为 cookie domain 的兼容性问题，同时精确匹配当前 host
- **D-04 Cookie 属性**：`Path=/; HttpOnly; SameSite=Lax`；生产环境加 `Secure`（box-configs 决定）。**不设 Max-Age**（session cookie 也可接受；或设置与现有 JWT TTL 一致的 7 天）
- **D-05 三个应用共享同一个 HS256 secret**：由 box-configs 统一渲染 `jwt_secret` 字段到 blade-agent 和 skill_registry 的 env。secret 泄露影响面扩大，但本地开发/内网部署场景可接受
- **D-06 后端 auth 依赖改双路**：优先读 `Authorization: Bearer`，无则 fallback 读 `blade_token` cookie。`localStorage` 现有行为保留，不破坏 Postman / 移动端等场景
- **D-07 前端启动预检**：`App.tsx` 在渲染路由前先 `GET /api/me` with `credentials: "include"`。200 → 直接进应用，**只更新内存 user state，不把 token 写 localStorage**（避免跨 app 登出不生效，详见 D-08）；401 → 显示登录页。OAuth callback / 密码登录等用户主动登录链路继续写 localStorage 以兼容 Bearer
- **D-08 登出链路**：`POST /api/auth/logout` 后端 `delete_cookie("blade_token")`；前端同步清 localStorage。关键约束：cookie-hydrated 的 session 不写入 localStorage，所以 A 端清 cookie 后 B 端下次请求 cookie 为空 → 401 → 跨 app 同步下线
- **D-09 blade-os 本轮不纳入**：它采用服务端 session + opaque `blade_session` cookie，机制差异较大。两个冒烟测试（技能发布、连接技能商店）只涉及 blade-agent ↔ skill_registry，blade-os 仅作门户打开外链，不影响核心链路

## 验收标准

1. 在 `http://192.168.120.97:8010` 登录 `admin/blade123` 成功
2. 直接打开 `http://192.168.120.97:8020`，不显示登录页，直接看到 blade-agent 主界面
3. 反向亦然（先登 8020 再开 8010）
4. 在 blade-agent 中打开某 skill 编辑页，点"发布"，能把 skill 推到 skill_registry 并看到新版本
5. blade-agent 首页的"技能商店连接状态"显示已连接、已拿到 stats
6. 在 skill_registry 点登出，刷新 blade-agent，blade-agent 也被登出

## 非目标

- blade-os 的 SSO 整合（另起任务）
- Silent auth / `prompt=none` 流程（cookie 方案后不需要）
- 把 localStorage 移除；它继续作为 fallback
