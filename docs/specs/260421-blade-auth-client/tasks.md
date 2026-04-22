# 实施计划

任务按垂直切片组织，每个任务原子 commit。跨 repo 任务在 prompt 里明确工作目录。

---

- [ ] 1. 建 `blade-auth-client` repo 骨架 + 首次发 PyPI 占位版（0.0.1）
  - 在 `~/code-space/blade-auth-client` 新建 repo，`git init`
  - 创建 `pyproject.toml`（hatchling / uv workspace 兼容 / Python 3.12+ / 包名 `blade-auth-client` / version `0.0.1`）
  - 创建包结构骨架（空 `__init__.py` + 模块子目录）
  - 写 README（包括安装、Casdoor 配置要求、快速上手）
  - 发布占位版到 PyPI（`uv build` + `uvx twine upload`）
  - 验证 `pip install blade-auth-client` 能装
  - _需求：需求 1 (AC 1, 6)、D-04, D-05_

- [ ] 2. 实现核心层（config / verifier / cookie / casdoor / users / errors）+ 单测
  - 所有模块按 design.md 第"模块职责"节实现
  - 单测覆盖：config env 解析、verifier（合法/过期/aud 不匹配/iss 错/JWKS cache hit&miss&fallback/算法降级防御）、cookie 属性断言、casdoor error-on-200、discovery 自动获取
  - 所有测试通过后 bump 版本到 `0.1.0` 并发 PyPI
  - _需求：需求 1, 3, 4, 9；D-09, D-14, D-16, D-18_

- [ ] 3. 实现 FastAPI 集成模块 + 单测
  - `make_current_user_dep`、`make_require_auth_dep`、`create_auth_router`
  - `/login`（state 绑定、`next` 白名单、带 `resource=<shared_audience>`）
  - `/callback`（state 校验、换 token、verify、ensure_user、写 cookie、302 到 next）
  - `/logout`、`/me`（扁平结构）、`/providers`（简化版）
  - 集成测试：完整 login→callback→me→logout 走通（mock Casdoor HTTP）
  - 发 PyPI `0.1.1`
  - _需求：需求 5；D-09_

- [ ] 4. 实现 Socket.IO 集成模块 + 单测
  - `make_auth_middleware` with auth.token → cookie fallback
  - 单测：握手 token 有效/无效/缺失/auth.token 缺失走 cookie
  - 发 PyPI `0.1.2`
  - _需求：需求 6；D-11_

- [ ] 5. 在 blade-auth-client repo 内构建预配置的 Casdoor Docker 镜像 + 联调环境
  - `casdoor-bootstrap/Dockerfile`：基于 `casbin/casdoor` 官方镜像，注入 `init_data.json`
  - `casdoor-bootstrap/init_data.json`：包含 `blade-hq` organization、三个 application（blade-agent / blade-os / skill-registry，各自独立 clientId + 共享 `resource_audience=blade-shared`）、provider、redirect_uris（含本地端口）、tokenFormat=JWT-Standard
  - `casdoor-bootstrap/docker-compose.yml`：拉起 Casdoor + 必要的 MySQL/Postgres，监听 `:9000`；供本地联调直接用
  - `docs/casdoor-setup.md`：
    - 配置要点清单（对应 requirements.md 需求 10 的 13 条验收）
    - 使用预构建镜像的快速上手（`docker compose up`）
    - 自定义配置的改造指南（把 init_data.json 作为模板）
  - `.env.example`：三端的 `.env.example` 供消费方抄
  - 验证：`docker compose up` 起来后能访问 `http://localhost:9000`，能通过 OIDC discovery `http://localhost:9000/.well-known/openid-configuration` 拿到配置
  - _需求：需求 10；关联端到端联调（任务 9）_

- [x] 6. blade-agent 接入共享包（本 worktree）
  - 当前分支（`jolly-nibbling-pinwheel`）直接改；不新开分支
  - 删除：`auth.py` HS256 + Casdoor 验证块、`auth_cookies.py`、`deps.py` 大部分、`routes/auth.py` 原路由、`oauth/consumer/routes.py` 大部分、本地密码登录前后端
  - 新增：`server/auth_setup.py`（装配）
  - 改造：`socketio_handlers.py` 握手
  - 前端：删本地密码登录 UI，验证 `auth-store.ts` / `socket.ts` / `client.ts` 兼容
  - 更新 `.env.example` 和启动/部署文档
  - 认证相关测试全部通过
  - _需求：需求 7, 8；D-01, D-02, D-13_

- [ ] 7. skill_registry 接入共享包（新 worktree）
  - 在 `~/code-space/skill_registry` 用 `git worktree add` 开分支 `feat/blade-auth-client-integration`
  - 删除：`jwt.py`、`deps.py` HS256 块、`routes.py` OAuth callback 块
  - 新增：实现 `LazyProvisioner` 协议对接 skill_registry 的 users DB 层
  - 改造：装配共享包
  - 保留：DB 层（`db.py`）、用户绑定业务
  - 测试全通 → push → PR（base: main）
  - _需求：需求 8；D-13_

- [ ] 8. blade-os 接入共享包（新 worktree）
  - 在 `~/code-space/blade-os` 用 `git worktree add` 开分支 `feat/blade-auth-client-integration`
  - 删除：`blade_token_service.py`、`auth.py` 的 hydrate 路径、`auth_service.py` 本地密码登录块、`oauth.py` 签发逻辑
  - 新增：实现 `LazyProvisioner`、装配共享包
  - 保留：`casdoor_adapter.py`（refresh_token 持久化如业务需要）、OAuth 绑定业务
  - 测试全通 → push → PR
  - _需求：需求 8；D-13_

- [ ] 9. 端到端联调（三端同时运行，使用任务 5 构建的本地 Casdoor 镜像）
  - `cd ~/code-space/blade-auth-client/casdoor-bootstrap && docker compose up -d` 启动预配置 Casdoor
  - 本机同时启动三端 app
  - 手工验证清单：
    - Casdoor 登录 blade-agent → 打开 skill_registry（同 host 不同 port）无感登录 ✓
    - 打开 blade-os 无感登录 ✓
    - blade-agent socket.io 连接成功 ✓
    - 登出 → 三端 cookie 都清空 ✓
    - 模拟 Casdoor 短时不可达（kill 进程 1 分钟）→ JWKS 缓存内已登录用户继续能用 ✓
    - 老 cookie（HS256 blade_token）出现 → 自动清除 + 重登 ✓
  - _需求：需求 2 (AC 5)、需求 8_

- [ ] 10. 三端 PR 协调合并
  - 三端 PR 都 approve 且联调通过后，按顺序合并：
    - blade-auth-client：无 GitHub，PyPI 发 0.1.0 稳定版（阶段 6 由反思后触发）
    - blade-agent → skill_registry → blade-os（顺序不重要，只要同日完成）
  - 每个 PR 合并后立刻在 main 分支验证
  - _需求：全部_
