# 技术设计 — Vibe Coding V2 应用发布能力

> 配套需求：[requirements.md](./requirements.md)。本设计落实 D-01 ~ D-10 全部决策。
> 本版已整合 Codex 独立审查（[review.md](./review.md)）的 15 条结论，修订点见 §0。

## 0. 基于审查的关键修订

| 编号 | 原设计问题 | 修订 |
|---|---|---|
| R1 | 端口段 23001–25000 与 V1 deploy 池冲突 | 改用 **25001–27000**；分配时叠加真实端口探测 + docker 绑定失败重试 |
| R2 | 重发「先删后分配」丢失旧端口 | 改**蓝绿式**：临界区内保留旧端口 → 起新 → 成功后删旧；失败保留旧应用 |
| R3 | label 不足以做端口真相源 | 澄清 D-04 范围：label 是**发布状态**真相源；端口可用性用 OS `bind` 探测 + docker 失败重试兜底（仍无数据库） |
| R4 | 硬链接快照污染开发态 | 禁用硬链接，默认 `shutil.copytree` 真实拷贝；reflink 仅在确认 CoW 时可选 |
| R5 | 默认全量含依赖的性能/缓存问题 | 强制排除 HOME 缓存（`.home`）等；依赖目录默认包含但加大小/超时保护，说明同路径前提 |
| R6 | 401 降级吞掉真实鉴权错误 | 区分「未配置/不可达/鉴权失败」三态，鉴权失败显式上报不静默 |
| R7 | 服务鉴权回退 user+CSRF 混淆 | blade-os 端 Bearer 不匹配直接 401，不回退浏览器鉴权 |
| R8 | os_app_id sanitize 未定义 | 明确生成规则 + 短哈希保唯一 + 长度 ≤64 |
| R9 | 下线先删容器丢 os_app_id | unpublish 先读 os_app_id 再删容器 |
| R10 | 对账误删刚上线应用 | 对账加宽限期 + 异步加锁；发布顺序保证容器可见后再 install |
| R11 | 容器状态模型不清晰 | 定义状态模型：对账基准=存在且未被用户下线的容器（含 exited），展示区分 running/restarting/exited |
| R12 | runtime_env 可覆盖 BLADE_* | 内部 `BLADE_*` 变量置于最终覆盖层，禁止被 runtime_env 覆盖 |
| R13 | 部署容器未复用 sandbox spec | 抽出 container spec builder，列出必须一致的参数 |
| R14 | registry 也需服务鉴权 | blade-os 服务鉴权覆盖 install/delete/registry 三者 |
| R15 | V1/V2 端口未隔离、管理页混淆 | 端口段隔离（R1）；管理页只展示 V2 应用 |

## 1. 架构概览

发布链路横跨 cli / host / server / web 四个模块，外加 blade-os 仓库的服务鉴权小改。核心是：**智能体在沙盒里写清单 + 跑 `blade deploy` → server 快照工作区 → host 复用 sandbox 镜像起部署容器并打 label → 可选推图标到 Blade OS**。已发布应用的状态真相源是 Docker label，无任何发布状态数据库表。

```
┌─ V2 沙盒容器（开发态，智能体+应用同容器）──────────────┐
│  智能体写 blade-app.yaml                              │
│  执行 /usr/local/bin/blade deploy                    │
│    └─ 读 BLADE_API_URL / BLADE_API_TOKEN / BLADE_SESSION_ID │
└───────────────┬──────────────────────────────────────┘
                │ POST /api/published-apps  (Bearer = 用户 PAT)
                ▼
┌─ blade-agent server ─────────────────────────────────┐
│  routes/published_apps.py                            │
│    → services/app_publish.py (PublishService)        │
│        1. 读 workspace/blade-app.yaml + 校验          │
│        2. 快照选定文件 → release 目录（真实拷贝）      │
│        3. host.DeployManager.deploy(...) 蓝绿替换     │
│        4. 容器可见后，若配置 Blade OS → install 图标   │
│    → services/blade_os_client.py（三态判断）          │
│    → 后台对账任务 reconcile()（宽限期+加锁）           │
└───────┬───────────────────────────┬──────────────────┘
        │ docker-py                  │ install/delete/registry
        ▼                            ▼  (Bearer = BLADE_OS_SERVICE_TOKEN)
┌─ host.DeployManager ──────┐   ┌─ blade-os 后端 ────────────┐
│ 复用 sandbox spec builder  │   │ 新增 service-token 鉴权依赖 │
│ 起容器/挂载快照/跑 start    │   │ 覆盖 install/delete/registry│
│ 打 blade.deploy=true 等label│   │ Bearer 不匹配→401(不回退)   │
│ 端口:label+bind探测+重试    │   │ 图标全站共享(暂不分用户)    │
└────────────────────────────┘   └────────────────────────────┘
        ▲ GET /api/published-apps (按 user_id label 过滤，仅 V2)
        │
┌─ web「我发布的应用」页面 ─────────────────────────────┐
│ /apps 路由 · 列表 · 访问链接(独立部署主入口) · 下线    │
└───────────────────────────────────────────────────────┘
```

## 2. 关键决策落实

| 决策 | 设计落实 |
|---|---|
| D-02 CLI 发布 | `blade deploy` / `deploy status` / `undeploy`；新注入 `BLADE_SESSION_ID` 自动识别会话 |
| D-03 清单产物 | 约定 `blade-app.yaml`；复用 sandbox 镜像起容器、挂载快照、跑启动命令，**零 build** |
| D-04 纯 label | 不建发布状态表；应用列表/状态/归属全部读 label。**端口可用性**用 OS 探测兜底（非数据库） |
| D-05 一会话一应用 | `blade.session_id` 标识；蓝绿替换 |
| D-06 端口池 | 25001–27000，纯扫描 label 候选 + bind 探测 + docker 绑定失败重试；重发复用旧端口 |
| D-07 推+对账+全站共享 | 上线 install、下线 delete；后台按 id 前缀+宽限期对账清孤儿；图标不分用户 |
| D-08 管理页面 | web 新页面，按 `blade.user_id` label 只显示当前用户的 V2 应用 |
| D-09 Blade OS 可选 | `BLADE_OS_BASE_URL` 空=未配置则跳过；配置后区分鉴权失败/不可达 |
| D-10 服务鉴权 | blade-os 加 `BLADE_OS_SERVICE_TOKEN`，覆盖 install/delete/registry |

## 3. 清单文件 `blade-app.yaml`

智能体在工作区根目录写入。极简、声明式、CLI 当场校验。

```yaml
name: 报销审批助手          # 必填，应用显示名（也用于图标标题）
start: pnpm preview --port 3000 --host 0.0.0.0   # 必填，容器内启动命令
port: 3000                 # 必填，应用在容器内监听端口
icon: "📋"                 # 可选，emoji；缺省用通用默认 emoji（🧩）
open_in: newTab            # 可选，newTab|sameTab|window，默认 newTab
include:                   # 可选，文件包含 glob（相对 workspace）；缺省=全部
  - "dist/**"
  - "server/**"
exclude:                   # 可选，额外排除 glob
  - "*.log"
```

**字段与快照规则**
- 必填缺失（name/start/port）→ server 返回指明字段的中文错误（需求 2-2）。
- **强制排除**（无论是否声明 include/exclude）：`.git`、`__pycache__`、`*.pyc`、`*.log`、`.DS_Store`，以及 **HOME 缓存目录 `.home`**（sandbox 把 HOME 指向 `/workspace/.home`，含 pip/npm 缓存，必须排除以免快照膨胀）。
- `node_modules` / `.venv` **默认包含**，理由与防护：
  - 部署容器与开发沙盒同镜像、同架构，且都把工作区挂在 `/workspace` **同一路径** → venv 的绝对路径（shebang、`pyvenv.cfg`）在部署容器内依然有效，node 原生模块 ABI 一致，可直接复用，**消除部署期重装依赖的失败**（相对 V1「排除并重装」的关键改进）。
  - 防护：快照阶段统计体积，超过阈值（实现时定，如数百 MB）记 warning 并在结果里提示；拷贝有超时保护。
  - 智能体可用 `include` 收窄到产物目录（如只 `dist/**`），自然不含依赖，由它自行决定。
- **快照方式**：默认 `shutil.copytree` 真实拷贝（覆盖式，一会话一份 `…/v2_app_release/<session_id>/`）。**禁止硬链接 `cp -al`**（会让线上写回污染开发态 workspace，R4）。仅当确认底层文件系统支持 reflink（CoW）时可选用以加速，否则不优化。

## 4. CLI 设计（cli 模块，Go）

照 `cli/internal/cmd/session.go` 的 cobra 模式新增 `cli/internal/cmd/deploy.go`，在 `root.go` 注册。

| 命令 | 说明 | 调用 |
|---|---|---|
| `blade deploy` | 发布/重发当前会话应用 | `POST /api/published-apps` |
| `blade deploy status` | 查看当前会话发布状态 | `GET /api/published-apps/{session_id}` |
| `blade undeploy` | 下线当前会话应用 | `DELETE /api/published-apps/{session_id}` |

- **session 自动识别**：读环境变量 `BLADE_SESSION_ID`（§7 注入），无需用户传参（需求 1-5），缺失给中文错误。
- **鉴权**：复用 `client.New()`（`BLADE_API_URL` + `BLADE_API_TOKEN`），不改 `client.go` 鉴权逻辑。
- **输出**：成功打印访问地址与状态（需求 1-3）；错误码沿用 `client.ErrKind` → `ExitCodeFor`（鉴权 4 / 网络 6 / 业务 2）。
- `deploy.go` 控制在百余行，超出可拆 `deploy_status.go`。

## 5. host 层：部署容器编排（新增 `host/deploy/`）

新增 `host/src/blade_agent/host/deploy/manager.py` 的 `DeployManager`。docker-py 直接调用放 host 层（符合「host 可用 docker-py、tool_host 禁止」约束）。

### 5.1 复用 sandbox 容器规格（R13）

抽出 sandbox 容器创建的公共参数为一个 **container spec builder**（从 `host/sandbox/docker.py` 现有 `_create_container` 逻辑提炼可复用部分），DeployManager 与 sandbox 共用，确保部署容器与开发沙盒在以下维度**完全一致**，避免「开发能跑、部署失败」：

- 镜像（engine 的 sandbox 镜像配置，不 build）
- 容器 `user`（非 root 策略）
- `HOME` 指向 `/workspace/.home`
- 基础 `environment`（pip/npm 镜像等）
- `extra_hosts`：`host.docker.internal:host-gateway`
- `working_dir`：`/workspace`

> 实现时若 `_create_container` 难以无损拆分，至少在 DeployManager 显式逐项对齐上述参数并加注释引用来源行。

### 5.2 Docker label 约定（发布状态真相源，D-04）

部署容器在现有 sandbox label 命名空间下新增：

| label | 含义 |
|---|---|
| `blade.deploy` | 固定 `"true"`，标识部署容器（区别 sandbox 容器） |
| `blade.session_id` | 归属会话（复用现有常量） |
| `blade.user_id` | 归属用户（管理页隔离依据） |
| `blade.app.name` | 应用显示名 |
| `blade.app.port` | 容器内应用端口 |
| `blade.app.host_port` | 宿主暴露端口 |
| `blade.app.icon` | 图标（emoji/text） |
| `blade.app.open_in` | 打开方式 |
| `blade.app.created_at` | 上线时间（Unix 时间戳） |
| `blade.app.os_app_id` | 推送到 Blade OS 的图标 id；未推送/推送失败则空 |

### 5.3 部署容器创建与状态模型

- **容器名**：`blade-deploy-<sanitized_session>-<short_uuid>`。
- **挂载**：release 快照目录 → `/workspace`（`rw`）。
- **command**：`sh -lc "<manifest.start>"`。
- **ports**：`{ "<app.port>/tcp": <host_port> }`。
- **资源**：长期运行的用户应用，给一组比 sandbox 略宽的默认 `mem_limit`/`pids_limit`（可配）。
- **restart**：`unless-stopped`，宿主重启后应用自动恢复（label 仍在 → 真相源不丢）。
- **状态模型（R11）**：列表展示容器的 `running` / `restarting` / `exited` 三态并映射为用户文案（运行中 / 重启中 / 已停止）；访问链接对非 running 状态弱化或提示。**对账基准 = 存在且未被用户主动下线的部署容器（含 exited/restarting）**，不以 running 为准，避免重启窗口误删图标。

### 5.4 端口分配（R1/R2/R3）

```
allocate_host_port(session_id) 在进程内 asyncio.Lock 临界区：
  deploys = docker.list(filters={label:"blade.deploy=true"}, all=True)
  1. 同会话已有部署容器 → 取其 blade.app.host_port 作为「保留端口」（重发稳定，需求7-3）
  2. 候选端口 = 25001..27000 中，排除：
       - 其它部署容器 label 的 host_port
       - 真实不可用端口（socket bind 探测，覆盖 V1 deploy / 手工进程 / 其它容器）
  3. 返回保留端口（若仍可用）或第一个候选
最终兜底：docker run 若因端口占用失败 → 顺延下一个候选重试
```

- 端口段 **25001–27000** 避开：sandbox 池 30000–30499、V1 test 21000–23000、V1 deploy 23001–25000。
- D-04 边界澄清：label 是「已发布应用」状态真相源；端口**可用性**由 OS `bind` 探测 + docker 绑定失败重试保证，**不引入数据库**。

### 5.5 DeployManager 接口

| 方法 | 职责 |
|---|---|
| `deploy(session_id, user_id, manifest, release_dir, os_app_id)` | **蓝绿替换**（R2）：临界区内读旧端口→分配/复用→起新容器并打全部 label→`reload` 确认运行→**成功后**删旧容器；新容器失败则保留旧容器、抛错 |
| `undeploy(session_id)` | 停止并删除该会话部署容器（force remove） |
| `list_deploys(user_id=None)` | 按 `blade.deploy=true`(+ 可选 `blade.user_id`) 过滤，解析 label + 容器状态为结构体 |
| `get_deploy(session_id)` | 单会话部署详情 + 运行状态 |
| `read_os_app_id(session_id)` | 删容器前读取 `os_app_id`（R9 下线用） |
| `list_all_os_app_ids()` | 所有部署容器（含 exited）的非空 `os_app_id`（对账基准） |

## 6. server 层

### 6.1 发布服务 `services/app_publish.py`（`PublishService`）

- **snapshot_workspace(session_dir, manifest)**：按 include/exclude + 强制排除规则真实拷贝到 `…/v2_app_release/<session_id>/`。
- **publish(session_id, user_id)**：
  1. 校验 session 归属 user（防发布他人会话）。
  2. 读 `workspace/blade-app.yaml`，校验必填字段。
  3. 快照工作区。
  4. 生成 `os_app_id`（§6.5 规则）。
  5. `DeployManager.deploy(...)` 蓝绿起容器，拿 host_port，**确认容器运行且 label 可见**。
  6. 若 Blade OS 已配置：`BladeOsClient.install(...)`；按三态处理（§6.2）：成功写 label `os_app_id`，鉴权失败/不可达则 label 置空并在返回体显式标注 `os_registered=false` + 原因。**install 失败不回滚容器**（应用本体已上线，需求 3-6）。
  7. 返回 `{ ok, app_name, url, host_port, os_registered, os_reason? }`。
- **unpublish(session_id, user_id)**（R9）：校验归属 → `read_os_app_id` 先取 → `DeployManager.undeploy` → 若配置 Blade OS 则 `BladeOsClient.delete(os_app_id)`。
- **list_apps(user_id)**：`DeployManager.list_deploys(user_id)` → 映射前端结构（含访问 URL、状态文案）。
- **访问 URL**：`http://{HOST}:<host_port>`（`{HOST}` 占位，前端用 `window.location.hostname` 替换；blade-os 图标同样用 `{HOST}`）。
- 行数控制：快照 / blade-os 客户端 / 对账分独立文件，单文件 < 1500 行（CI 强制）。

### 6.2 Blade OS 客户端 `services/blade_os_client.py`（R6/R7/R14）

| 方法 | 调用 |
|---|---|
| `is_configured()` | `BLADE_OS_BASE_URL` 非空 |
| `install(os_app_id, title, icon, external_url, open_in)` | `POST {BASE}/api/v1/apps/install`，`Authorization: Bearer {SERVICE_TOKEN}` |
| `delete(os_app_id)` | `DELETE {BASE}/api/v1/apps/{os_app_id}` |
| `list_blade_app_ids()` | `GET {BASE}/api/v1/apps/registry`，过滤 id 前缀 `blade-app-` |

**三态错误处理（R6）**——绝不把鉴权失败静默当未配置：
- `BLADE_OS_BASE_URL` 为空 → **未配置**，整体跳过推送/对账（D-09），`os_registered=false, reason="未配置"`。
- 已配置但连接失败/超时 → **不可达**，记 warning，`os_registered=false, reason="不可达"`。
- 已配置但返回 401/403 → **鉴权失败**（token 配错/blade-os 未升级），记 **error** 日志，`os_registered=false, reason="鉴权失败"`，发布主流程仍成功但明确告知图标未注册。
- 请求体按 blade-os `InstallAppRequest`：`type=external`、`externalUrl=http://{HOST}:<host_port>`、`openIn`；`icon` 用 emoji 走 `{text}`（blade-os install 的 `text` 字段无长度硬限制，普通 emoji 安全，`apps.py:54-57`），清单未给 `icon` 时用通用默认 emoji（如 `🧩`）**同样走 `{text}`，不依赖 blade-os 内置 `builtin` key**，避免 key 不存在导致渲染失败。

### 6.3 REST 路由 `routes/published_apps.py`

前缀 `/api/published-apps`，全部 `Depends(get_current_user_id)`：

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/api/published-apps` | 发布/重发（body `{session_id}`，CLI 调用） |
| GET | `/api/published-apps` | 当前用户已发布应用列表（仅 V2） |
| GET | `/api/published-apps/{session_id}` | 单会话发布状态 |
| DELETE | `/api/published-apps/{session_id}` | 下线 |

在 `server/app.py` 用 `include_router` 注册。

### 6.4 对账任务（R10）

`services/app_publish.py::reconcile()`：
```
若 BladeOsClient.is_configured():
  alive = DeployManager.list_all_os_app_ids()      # 含 exited，未被下线的容器
  registered = BladeOsClient.list_blade_app_ids()  # blade-os 上 blade-app-* 图标
  for app_id in registered - alive:
      若该 app_id 对应图标"年龄" > 宽限期:           # 防误删刚注册、容器尚未可见
          BladeOsClient.delete(app_id)
```
- **宽限期**：只删孤儿存在超过阈值（如数分钟）的图标，避开「install 成功、容器创建/标记中」的并发窗口。
- **触发**：① 后台定时循环（间隔可配，用 server lifespan 启动的 asyncio 任务，实现时勘定现有机制）；② 管理页 GET 列表时**异步加锁**触发一次（与正在发布的 publish 用同一把锁，避免并发误删）。
- 仅删 `blade-app-` 前缀图标，绝不碰 blade-os 其它应用。

### 6.5 os_app_id 生成规则（R8）

```
base = lower(session_id 中保留 [a-z0-9-]，其余替换为 '-')
若 base 与原 session_id 不同（发生了替换/可能冲突） 或 base 不以字母开头:
    os_app_id = "blade-app-" + base + "-" + short_hash(session_id)   # short_hash 取 session_id 的 6 位十六进制
否则:
    os_app_id = "blade-app-" + base
最终截断保证总长 ≤ 64，且必须匹配 ^[a-z][a-z0-9-]{1,63}$
```
当前 session_id 形如 `0529-1830-ab12`（见 `host/_engine_helpers.py:341`），天然合法且短；引入 short_hash 是为兼容未来/历史的 UUID、大写、超长 id，杜绝两个会话映射到同一 id。

## 7. 沙盒环境注入改动（host + server，R12）

`server/deps.py` 的 `_make_env_resolver` 闭包（能拿到 `session_id`）中新增 `BLADE_SESSION_ID`。**覆盖优先级修正**：`BLADE_SESSION_ID` 与 `BLADE_API_URL`/`BLADE_API_TOKEN` 等内部 `BLADE_*` 变量必须置于合并链**最终覆盖层**，禁止被 `runtime_env_store` 的用户/前端变量覆盖（否则 CLI 可能发布到错误 session/后端）。其余注入不变。

## 8. web 层：「我发布的应用」页面

- **路由**：`App.tsx` 新增 `<Route path="/apps" component={PublishedAppsPage} />`（lazy）。
- **页面**：`web/apps/web/src/pages/PublishedAppsPage.tsx`，`useQuery` 拉 `GET /api/published-apps`，列表展示：名称、访问链接（可点击，独立部署主入口，需求 4-3）、上线时间、运行状态文案；每行「下线」按钮调 `DELETE`（确认弹窗）。
- **API client**：`web/packages/agent-kit/src/client/resources/published-apps.ts`：`listPublishedApps()` / `unpublishApp(sessionId)`。
- **schema**：`web/packages/agent-kit/src/react/schemas/published-apps.ts`（arktype）定义 `PublishedApp`。
- **入口**：`HomeSidebar` 加导航链接。
- 遵循项目 React 约定：派生状态 `useMemo`、数据 `useQuery`、Zustand 原子 selector、不滥用 useEffect/useRef。

## 9. blade-os 改动（独立仓库，worktree + PR，D-10 / R7 / R14）

**唯一改动：服务鉴权依赖**，覆盖 install / delete / **registry** 三个接口。
- `backend/app/api/deps.py`：新增依赖 `get_service_or_user`：
  - 若请求带 `Authorization: Bearer <token>`：用 `hmac.compare_digest` 比对环境变量 `BLADE_OS_SERVICE_TOKEN`。命中→视为服务身份、**跳过 CSRF**；**不命中→直接 401 服务鉴权失败，不回退浏览器鉴权**（R7，避免配置错误被混淆为未登录）。
  - 无 Authorization header → 回退现有 `get_current_user` + `require_csrf`（保留浏览器用户原路径）。
- `backend/app/api/v1/apps.py`：`install` / `delete` / `registry` 路由鉴权依赖改用 `get_service_or_user`。
- 配置：`.env` 新增 `BLADE_OS_SERVICE_TOKEN`。
- **不动** `installed_apps` 表（全站共享，D-07），不加 user_id。
- 独立 PR；blade-agent 侧对「blade-os 未升级（仍要求 user/CSRF）」表现为 401 → 归类「鉴权失败」显式上报（§6.2），不静默。

## 10. 配置项汇总

| 配置 | 位置 | 说明 |
|---|---|---|
| `BLADE_SESSION_ID` | 沙盒环境（server 注入，最终覆盖层） | CLI 识别当前会话 |
| `BLADE_OS_BASE_URL` | blade-agent server `.env` | Blade OS 后端地址；空=不集成（D-09） |
| `BLADE_OS_SERVICE_TOKEN` | blade-agent + blade-os 双方 `.env` | 服务调用共享密钥（D-10） |
| 部署端口范围 | 常量/配置 | 默认 25001–27000 |
| 对账间隔 / 宽限期 | 配置 | 默认数分钟 |
| 依赖快照大小阈值 | 配置 | 超阈值仅告警 |

## 11. 安全考虑

- **会话归属校验**：发布/下线/查询都校验 session 属于鉴权用户。
- **服务密钥隔离**：`BLADE_OS_SERVICE_TOKEN` 只在 blade-agent server 持有，**绝不注入沙盒**（沙盒只拿用户 PAT）；blade-os 用 `compare_digest` 防时序攻击。
- **部署容器运行用户代码**：保留资源限制；复用 sandbox 非 root 用户策略；仅暴露 manifest 声明端口。
- **对账只删自己**：严格限定 `blade-app-` 前缀 + 宽限期，杜绝误删。
- **内部 env 不可覆盖**：`BLADE_*` 置最终覆盖层（R12）。

## 12. 测试策略

| 层 | 测试 |
|---|---|
| CLI | 命令解析、`BLADE_SESSION_ID` 缺失报错、错误码映射 |
| host DeployManager | 端口分配（复用/避让 V1/bind 探测/并发锁/docker 失败重试）、蓝绿替换失败保留旧、label 读写、状态模型 |
| server PublishService | 清单校验、快照排除规则（含 `.home`）、归属校验、blade-os 三态降级、os_app_id 生成与边界 |
| 对账 | 孤儿识别 + 宽限期不误删刚上线、前缀过滤不误删、与发布并发加锁 |
| blade-os | 服务 token 命中放行 / 不命中 401 不回退 / 无 header 走 user+CSRF；registry 服务访问可用 |
| web | 列表渲染、下线交互、访问链接拼装、状态文案 |
| E2E | 发布 demo → 容器起 + host_port 可访问 → 图标推送 → 重发复用端口 → 下线清容器+图标 → 对账清孤儿 |

## 13. 文件清单

**新增**
- `cli/internal/cmd/deploy.go`
- `host/src/blade_agent/host/deploy/__init__.py`、`manager.py`、（如需）`container_spec.py`
- `server/src/blade_agent/services/app_publish.py`、`blade_os_client.py`
- `server/src/blade_agent/server/routes/published_apps.py`
- `web/apps/web/src/pages/PublishedAppsPage.tsx`
- `web/packages/agent-kit/src/client/resources/published-apps.ts`
- `web/packages/agent-kit/src/react/schemas/published-apps.ts`

**修改**
- `cli/internal/cmd/root.go`（注册命令）
- `server/src/blade_agent/server/deps.py`（注入 `BLADE_SESSION_ID`，覆盖层）
- `server/src/blade_agent/server/app.py`（注册路由、启动对账任务）
- `host/src/blade_agent/host/sandbox/docker.py`（抽出 container spec builder，如可行）
- `web/apps/web/src/App.tsx`（路由）、`components/home/HomeSidebar.tsx`（入口）
- blade-os：`backend/app/api/deps.py`（新增 `get_service_or_user`）、`backend/app/api/v1/apps.py`（install/delete/registry 鉴权）
- V2 Solution `AGENTS.md.j2`（教智能体写清单+发布，**提示词改动单独征求用户许可，不在本批次自动执行**）

## 14. 待实现时细化的点（不影响架构）

- 快照 reflink 检测的具体判断与回退。
- 部署容器资源限制、依赖大小阈值的具体数值。
- 对账后台任务挂载方式（lifespan 后台协程 vs 现有调度器）。
- container spec builder 的具体拆分边界（无损复用 vs 显式逐项对齐）。

## 15. 端到端测试与后续修复

在 mock 鉴权 + 沙盒模式下做了浏览器端到端验证（创建后端、真实 docker 起部署容器、前端 `/apps` 页面），通过项：
- `/apps` 页面渲染、鉴权、空状态、列表（emoji 图标 / `{HOST}` 替换 / 状态文案 / 时间格式）、下线确认弹窗与成功提示。
- DeployManager 真实起容器（端口 25001、HTTP 可达）、按 user_id label 隔离列出、真实下线删容器。

端到端额外发现并修复的两个真实 bug（已各自单独提交）：

| 编号 | 问题 | 修复 |
|---|---|---|
| E1 | `unpublish`/`get_app` 归属校验依赖 `engine.get_session`（session 记录），会话删除后部署容器仍在却无法下线（违背 D-04 与需求 4） | 归属校验改为基于部署容器 label 的 `blade.user_id`，容器存在即可下线/查看，与 label 真相源一致 |
| E2 | 部署容器复用 `blade.session_id` label 被 sandbox 孤儿回收器扫到；它无 `blade.last_active`/心跳，`read_last_active` 返回 `0.0`，被判定 idle 数十年而删除 → 已发布应用活不过一次 reaper | `reap_orphans` 跳过 `blade.deploy=true` 容器（部署容器有独立生命周期：`unless-stopped` + 用户下线 + 对账） |
