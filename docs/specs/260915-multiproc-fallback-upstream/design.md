# 设计 · Go 生成的 nginx 兜底 upstream 跟随 worker 数

> Issue：https://github.com/blade-hq/blade-agent/issues/2756
> 关联：[260913-cross-worker-room-fanout](../260913-cross-worker-room-fanout/design.md)（同为多 worker 下的归属/转发问题）、#2650（引入多 worker 与 hash 分流）

## 1. 问题

多 worker 部署下，**会话 owner 几乎全部集中在主 worker（18020）**。

192.168.130.220（`BLADE_AGENT_PYTHON_WORKERS=8`）压测实测：

| 维度 | 结果 |
|---|---|
| `first_hop` 种类 | 7 个 worker（nginx 分流正常） |
| **`owner` 种类** | **1 个**（`http://127.0.0.1:18020`，5622/5630） |
| 归属表 | 135 个会话 / **30 个不同用户**，131 个 owner=18020 |
| `action=proxy` | 32%（转发回 owner） |
| 18020 实际处理 | **99.4%** |
| 用户可见延迟 | 纯常量端点 `/api/version` p50 **923ms**；`/config.json` p50 **3.43s** |

宿主机 CPU **未饱和**（idle 55-62%），瓶颈是单进程串行处理。

## 2. 根因

链路上有三段，前两段已支持多 worker，**第三段没有**：

| 层 | 多 worker 支持 | 状态 |
|---|---|---|
| `docker/runtime/nginx.conf.template` | `/api/`、`/socket.io/` 用 `${BLADE_AGENT_API_UPSTREAM}` / `${BLADE_AGENT_SOCKET_UPSTREAM}` | ✅ |
| `docker/runtime/entrypoint.sh:99-107` | 按 worker 数把上述变量设为 `blade_agent_uvicorn` 或 `blade_agent_http_workers` | ✅ |
| **`ba routes --nginx-map` 生成的 `blade-agent-go-route-maps.conf`** | 8 处 `default http://blade_agent_uvicorn;` **硬编码** | ❌ |

`ba/internal/server/server.go:1290`、`:1323` 两处 `Fprintln`，在循环里展开成 8 处。

`blade_agent_uvicorn` 只含一个 server：

```nginx
upstream blade_agent_uvicorn {
    server 127.0.0.1:${BLADE_AGENT_INTERNAL_PORT};
}
```

### 为什么这会决定会话 owner

`POST /api/sessions`（创建会话）的 nginx 求值：

```nginx
location ~ ^/api/sessions/?$ { proxy_pass $ba_sessions_list; }
# $ba_sessions_list → $args 为空 → $ba_get
# $ba_get           → 方法不是 GET → default
# default           → http://blade_agent_uvicorn → 只落主 worker
```

而 Python 侧创建路径**不转发**（`session_route_proxy.py:65`）：

```python
session_id = extract_session_id_from_path(request.url.path)
if session_id is None:
    return await call_next(request)     # POST /api/sessions 不匹配 → 本地创建
```

绑定用的是**当前进程地址**（`deps.py:730`）：

```python
engine.set_session_create_callback(
    lambda sid, _user_id: session_service_route_store.bind(sid, current_service_url)
)
```

**nginx 让创建恒定落主 worker → owner 恒定绑主 worker。** 后续请求虽然被 hash 分散到 8 个 worker，但查表发现 owner 是主 worker，于是 32% 走 `action=proxy` 转发回来。

## 3. 目标与非目标

**目标**

- 多 worker 部署下，Go 生成的路由 regex 兜底的请求也按 `blade_token` 一致性 hash 分流。
- 单 worker 部署行为**逐字节不变**。
- 保持「同一用户的 HTTP 与长连接落同一 worker」这条不变量（#2650 的既定设计）。
- 生成产物仍是**确定性静态文件**，CI 的 `git diff --exit-code` 校验继续有效。

**非目标**

- 不改 hash 算法本身，不改 `blade_token` 的来源。
- 不改 Python 侧的创建/绑定逻辑（`bind` 的时机与语义没有问题）。
- 不处理模板里显式写死 `blade_agent_uvicorn` 的那批 location（`/config.json`、`/app-proxy/`、`/ws/`、`/static/`、`/frontend_config/` 等）——它们各有理由（见 §8）。

## 4. 关键约束

**C1. 生成产物必须确定性。** `docker/runtime/blade-agent-go-routes.conf` 与 `blade-agent-go-route-maps.conf` 是**构建时由 `make routes` 生成、提交进仓库**的，CI 跑 `make routes` 后 `git diff --exit-code` 校验（`.github/workflows/ci.yml:228-229`）。因此生成器**不能输出随运行时环境变化的文本**。

**C2. `envsubst` 不覆盖生成文件。** `entrypoint.sh:111` 的 `envsubst` 只作用于 `nginx.conf.template`。生成的 include 是 Dockerfile 直接 `COPY` 进镜像的（`cicd/Dockerfile:262-263`），不过 envsubst。

**C3. `proxy_pass` 带变量时不走 upstream 块的 `hash` 指令。** nginx 对带变量的 `proxy_pass` 做 URL 解析。但当前配置已在依赖这个形状（`proxy_pass $ba_get;`，值为 `http://blade_agent_go`），说明**变量指向 upstream 块名是当前可用的**，本设计沿用同一形状，不引入新机制。

**C4. daemon worker 必须保持固定。** `/ws/daemon` 与 daemon 连接表是进程内的，不能分散（模板 `:88-94` 注释）。本设计不碰 `blade_agent_daemon_worker`。

## 5. 设计

### 5.1 选定方案：生成器输出单一「Python 兜底」变量名（已验证可行）

生成器把 8 处 `default http://blade_agent_uvicorn;` 改为：

```nginx
    default $blade_agent_python_upstream;
```

并在 `nginx.conf.template` 的 http 上下文中、**go-route-maps include 之前**用 `map` 定义该常量变量：

```nginx
# Go 生成的路由 map 需要「不归 Go 管的请求交给谁」。该值随 worker 数变化
# （单 worker 用 blade_agent_uvicorn，多 worker 用 blade_agent_http_workers），
# 而生成产物是进仓库的静态文件、不做运行时替换，所以由本模板经 envsubst 注入。
#
# 用 map 而不是 set：set 在 http 上下文非法（nginx 直接报
# "set directive is not allowed here"），已实测。
map $host $blade_agent_python_upstream {
    default ${BLADE_AGENT_PYTHON_UPSTREAM};
}
```

`entrypoint.sh` 在与 `BLADE_AGENT_API_UPSTREAM` 相同的分支里赋值，并加进 `envsubst` 白名单：

```bash
if ((python_workers == 1)); then
    export BLADE_AGENT_API_UPSTREAM="http://blade_agent_uvicorn"
    export BLADE_AGENT_PYTHON_UPSTREAM="http://blade_agent_uvicorn"   # 新增
else
    export BLADE_AGENT_API_UPSTREAM="http://blade_agent_http_workers"
    export BLADE_AGENT_PYTHON_UPSTREAM="http://blade_agent_http_workers"   # 新增
fi
```

#### 已验证的两个事实（在 192.168.130.220 的 box-ba 容器内实测）

**（1）`set` 在 http 上下文不可用**

```
[emerg] "set" directive is not allowed here
```

所以本方案用 `map $host $var { default ...; }` 的形式定义常量变量。

**（2）`map` 的 value 可以引用另一个 `map` 定义的变量，且变量值为 upstream 块名时
能正确走 upstream 块（无需 `resolver`）**

用线上真实 upstream 名构造最小配置（`map $host $py_upstream { default http://blade_agent_http_workers; }` + `map $request_method $test_dispatch { default $py_upstream; POST http://blade_agent_go; }` + `location / { proxy_pass $test_dispatch; }`）：

```
nginx -t                      → success
GET  /api/version  ×4         → 200 {"version":"2610.0.0-beta.71","min_sdk":"1.1.1"}
```

**这同时解答了 C3 的隐患**：变量值为 upstream 块名时，nginx 会查 upstream 块而不是做 DNS 解析。现有配置的 `proxy_pass $ba_get;`（值为 `http://blade_agent_go`）本来就是这么工作的。

**为什么不用 `envsubst` 直接替换生成文件**：生成文件要过 CI 的 `git diff --exit-code`（C1）。若生成器直接输出 `${BLADE_AGENT_PYTHON_UPSTREAM}` 并在运行时对生成文件也做 envsubst，就需要改变 Dockerfile 的 COPY + entrypoint 的渲染流程，且会让「仓库里的文件」和「运行时的文件」不再一致，CI 校验的语义被削弱。

### 5.2 已放弃的备选方案 B

最初考虑让生成器输出可被 `envsubst` 识别的占位符、让生成文件也过一遍 envsubst。**因与 C1 张力过大而未采用**：会让仓库里的文件与运行时文件不再逐字节一致，削弱 CI 校验语义。§5.1 既已验证可行，不需要此备选。

### 5.3 不改的部分

- 生成器输出 `map` 的**结构**不变，只改 `default` 的值。
- `GET http://blade_agent_go;` 等 Go 承接分支不变。
- `$ba_sessions_list` 的 `$args` 分支逻辑（q 搜索相关的正则）不变。
- `nginxMethodVariable` / `nginxUpstreamVariable` 的命名规则不变。

## 6. 关键不变量

| # | 不变量 |
|---|---|
| **I1** | 单 worker 部署（`BLADE_AGENT_PYTHON_WORKERS=1` 或未设）的 nginx 配置与改动前**逐字节一致**（或语义等价且经测试固化）。 |
| **I2** | **同一 `blade_token` 的 `/api/`、`/socket.io/`、以及 Go regex 兜底的请求落同一 worker。** 这是 #2650 的既定设计，破坏它会导致会话状态分裂。 |
| **I3** | 生成产物确定性：`make routes` 在相同源码下产出相同文件，CI 的 `git diff --exit-code` 通过。 |
| **I4** | daemon worker 保持固定，`/ws/daemon` 不走 hash。 |
| **I5** | Go 承接的方法（`GET http://blade_agent_go` 等）不受影响。 |

## 7. 验收

| 约定/场景 | 验证方式 | 预期 |
|---|---|---|
| I1 单 worker | 设 `BLADE_AGENT_PYTHON_WORKERS=1` 渲染模板，与改动前的渲染结果对比 | 二者等价 |
| I2 同用户同 worker | 多 worker 下用同一 `blade_token` 分别打 `/api/version`、`/socket.io/`、`POST /api/sessions`，观察落点 | 三者落同一 worker |
| **核心场景** | 多 worker 部署，多用户各创建若干会话，查 `session_service_routes.service_url` 分布 | 接近 N 等分，**不再恒为单一值** |
| owner 种类 | 同上，统计日志 `owner=` 的不同值个数 | 随用户数增长 |
| `action=proxy` 占比 | 同上 | 显著下降 |
| I3 确定性 | `cd ba && make routes && git diff --exit-code` | 无 diff（生成产物已在本次改动中提交） |
| I4 daemon | 多 worker 下测 `/ws/daemon` | 仍固定到 daemon worker |
| I5 Go 方法 | 多 worker 下打 `/api/sessions`（GET，带 q） | 仍由 Go 处理 |

**回归**：`tests/test_cluster_nginx_config.py` 全部用例，特别是 `test_runtime_nginx_lets_go_route_regexes_own_api`（pin 了「regex 抢 /api/」这个缺陷）与 `test_daemon_worker_only_exists_for_multiple_workers`。Go 侧 `ba/internal/server/server_test.go::TestGenerateNginxMapsUsesHttpContextAndMethodFallback` 需同步更新断言。

## 8. 未纳入范围的相关问题

以下 location 在模板里**显式**写死 `blade_agent_uvicorn`，多 worker 下同样只落主 worker。本设计**不改**它们，但记录在此：

| location | 实测 | 不纳入的理由 |
|---|---|---|
| `/config.json` | p50 **3.43s** | 需要单独确认：它是 `def`（同步）端点 + `load_public_endpoints()` 每次读文件无缓存 + `Cache-Control: no-store`，被前端轮询。**这是端点自身的问题，改 upstream 只是把负载摊开、掩盖根因。** 建议单独处理（见下） |
| `/api/config` | p50 0.054s | 走 `/api/` 哈希，已正常 |
| `/app-proxy/` | — | 发布应用代理，需确认是否有「必须固定」的理由 |
| `/ws/` | — | 需确认是否与 daemon 连接表相关（若相关则必须固定） |
| `/static/`、`/frontend_config/` | — | 静态类，影响面小 |

**`/config.json` 建议单独开 issue**：它是「同步端点 + 无缓存读文件 + 前端轮询」的组合，即使分摊到 8 个 worker，单 worker 上仍是每请求一次文件 IO。

## 9. 风险

| 风险 | 缓解 |
|---|---|
| ~~§5.1 的变量引用在 nginx 上不成立~~ | **已排除**：实证 `set` 不可用、`map` 间接引用可用，且无需 resolver |
| 创建请求改走 hash 后，业务上依赖「创建落主 worker」的隐式假设 | 全仓库搜索是否有按 `BLADE_AGENT_INTERNAL_PORT` 硬编码主 worker 的逻辑；`tests/test_multi_uvicorn.py` 已有跨 worker 的用例可扩展 |
| 生成产物变更导致其他部署（windows-dev 等）行为变化 | I1 覆盖单 worker；entrypoint 是唯一入口，`BLADE_AGENT_PYTHON_UPSTREAM` 在各分支都有值 |
| 变量形式下 `proxy_pass` 失去 `keepalive` 复用 | 现有 `$ba_get` 已是变量形式且模板有 `keepalive 32`，形状一致；上机后对比 `TIME-WAIT` 数量确认无退化 |

## 10. 实施步骤

1. ~~验证 §5.1 可行性~~ —— **已完成**（见 §5.1 的两个已验证事实）。
2. **改生成器**：`ba/internal/server/server.go:1290`、`:1323` 两处 `Fprintln` 的 `default` 值改为 `$blade_agent_python_upstream`。
3. **改模板**：在 go-route-maps include 之前加入 `map $host $blade_agent_python_upstream { default ${BLADE_AGENT_PYTHON_UPSTREAM}; }`。
4. **改 entrypoint**：新增 `BLADE_AGENT_PYTHON_UPSTREAM` 的赋值与 `envsubst` 白名单。
5. **重生成产物**：`cd ba && make routes`，提交两个 conf。
6. **加测试**：单 worker 等价性、同用户同 worker 不变量、Go 方法不受影响。更新 `ba/internal/server/server_test.go::TestGenerateNginxMapsUsesHttpContextAndMethodFallback` 与 `tests/test_cluster_nginx_config.py` 的断言。
7. **上机验证**：按 §7 的核心场景验收。
