# 技术设计：Blade CLI v1 + Token 自动注入

## 1. 架构概览

```
┌─────────────────────────────┐
│  Sandbox (local / docker)   │
│                             │
│   $ blade memory search ... │──┐
│                             │  │  HTTP + Bearer
│   env:                      │  │
│   BLADE_API_URL=...         │  │
│   BLADE_API_TOKEN=sk-blade- │  │
└─────────────────────────────┘  │
                                 ▼
                  ┌──────────────────────────────┐
                  │   Blade Server (FastAPI)     │
                  │                              │
                  │  api_key_middleware (hash 校验)│
                  │  ├ /api/memories/*            │
                  │  └ /api/user/api-keys/*       │
                  └──────────────────────────────┘
                                 │
                                 ▼
                  ┌──────────────────────────────┐
                  │  SQLite (.sessions.db)       │
                  │  user_api_keys (+ plaintext) │
                  │  memories                    │
                  └──────────────────────────────┘
```

数据流：
1. 用户首次通过 casdoor 完成 OAuth → `BladeAgentProvisioner.provision_user` 在新建用户分支自动创建一个 token
2. 用户在前端创建 session → session 创建 endpoint 末尾 check-and-create 兜底
3. Session 启动时 `RuntimeEnvStore` 注入 `BLADE_API_URL` + `BLADE_API_TOKEN`（取该用户 `created_at` 最早的 active token）
4. 沙盒进程继承 runtime_env → CLI 直接读环境变量
5. CLI → REST → `api_key_middleware` 验 hash → 路由处理 → 返回 JSON
6. CLI 默认格式化为文本输出，`--json/--jq` 可选

## 2. 文件清单

### 2.1 后端改动（Python）

| 文件 | 改动 |
|------|------|
| `server/src/blade_agent/server/api_keys.py` | `ApiKeyRecord` 加 `plaintext: str \| None` 字段；`ApiKeyStore.create()` 同时写 `plaintext` 列；`list_active` / `get` 返回包含 plaintext |
| `server/src/blade_agent/server/migrations/<n>_apikey_plaintext.sql` | `ALTER TABLE user_api_keys ADD COLUMN plaintext TEXT NULL;` |
| `server/src/blade_agent/server/routes/api_keys.py` | `ApiKeyPublic` schema 加 `plaintext: str \| None`；`_to_public` 透传 |
| `server/src/blade_agent/server/auth_setup.py` | `BladeAgentProvisioner.provision_user` 中识别"首次创建用户"分支，调用 `ApiKeyStore.create(user_id, "系统自动创建")` |
| `server/src/blade_agent/server/auth.py` | `find_or_create_oauth_user` 返回是否首次创建，或新增信号 `was_created`（**实现细节由 Codex 决定**） |
| `server/src/blade_agent/server/routes/sessions.py` | session 创建端点末尾 `_ensure_user_has_api_key(user_id)` 兜底 |
| `server/src/blade_agent/server/deps.py` | 新增 `_compose_session_env(user_id, session_id)` 工具函数，在 session 启动时计算 `BLADE_API_URL` + `BLADE_API_TOKEN` 写入 `RuntimeEnvStore` |
| `server/src/blade_agent/server/config.py` | 暴露当前后端 URL（host + port），供注入使用 |

### 2.2 新建 Go CLI 项目

```
cli/
├── go.mod                       # module github.com/.../blade-cli
├── go.sum
├── main.go                      # cobra root
├── internal/
│   ├── client/
│   │   └── client.go            # resty client，读 env，统一错误处理
│   ├── format/
│   │   ├── text.go              # 默认语义化输出
│   │   ├── json.go              # --json 序列化
│   │   └── jq.go                # 嵌入 itchyny/gojq 做 --jq
│   └── cmd/
│       ├── root.go              # 顶层 cobra.Command + 全局 flag
│       ├── version.go           # blade version
│       └── memory.go            # blade memory search/list/get/write
└── README.md
```

依赖：
- `github.com/spf13/cobra` 命令路由
- `github.com/go-resty/resty/v2` HTTP
- `github.com/itchyny/gojq` jq 表达式
- 仅标准库 + 三个三方包，编译后单二进制

### 2.3 构建/分发

| 文件 | 改动 |
|------|------|
| `cli/Makefile` | `make build` / `make build-linux-amd64` / `make build-linux-arm64` |
| `docker/sandbox-images/default/Dockerfile` | 顶部加 `blade-cli-builder` multi-stage（`golang:1.22-alpine` 编译），主镜像末尾 `COPY --from=blade-cli-builder /out/blade /usr/local/bin/blade` |
| `docker/sandbox-images/default/Dockerfile`（其它 COPY） | 6 个 COPY 加 `docker/sandbox-images/default/` 路径前缀（因 build context 改成仓库根） |
| `.github/workflows/sandbox-image.yml` | `context: .`（原为 `docker/sandbox-images/default`），让 Dockerfile 能 COPY `cli/` |
| `scripts/build_sandbox_images.sh` | `docker build -f $dir/Dockerfile $REPO_ROOT`（原为 `docker build $dir`） |
| `.dockerignore` | 已排除 .venv / workspace / node_modules，仓库根作 context 不会爆 |

Go 编译是独立 stage，`cli/` 不变时整层缓存命中（约 0 秒），变更时仅重编（约 10-20 秒）。


## 3. 关键设计决策详解

### 3.1 Token 明文存储（D-03）

**Schema 变更**：
```sql
ALTER TABLE user_api_keys ADD COLUMN plaintext TEXT NULL;
```
- 存量行 plaintext = NULL，前端展示"原文不可用，请重新生成"
- 新建行 plaintext 与 hash 同时写入

**鉴权路径不变**：`api_key_middleware` 继续基于 `hash` 字段查表，避免一次性看不见原文的负担转嫁到鉴权性能。

**响应改造**：`ApiKeyPublic.plaintext: str | None`，list/get 都返回；create 的 `ApiKeyCreateResponse.plaintext` 维持向后兼容。

### 3.2 自动 Token 创建（D-04）

**两处插入点**：

**位置 A：新用户注册时**（`auth_setup.py` 的 `BladeAgentProvisioner.provision_user`）：
- 现状：`ensure_casdoor_user` 是 idempotent upsert，每次受保护请求都会调
- 需要区分"首次创建"与"复用现有用户"——通过修改 `UserDB.ensure_casdoor_user` 或 `find_or_create_oauth_user` 返回 `(user, was_created: bool)`，或新增 `is_first_provision` 信号
- 仅在 `was_created` 为真时调 `ApiKeyStore.create(user.id, "系统自动创建")`

**位置 B：session 创建端点兜底**（`routes/sessions.py`）：
- session POST 创建成功后，检查 `ApiKeyStore.list_active(user_id)` 是否为空
- 为空则调 `ApiKeyStore.create(user_id, "系统自动创建")`
- 兼容存量用户（他们注册时还没有这个自动 token 流程）

**Token 名称冲突处理**：若用户已有一个 `name="系统自动创建"` 的 active token（手动建过同名），check-and-create 应跳过创建。位置 A 因为是新用户分支，不会有冲突。

### 3.3 沙盒环境变量注入（D-04）

**注入时机**：session 创建后 / 任何一次 chat 调用前——具体选择**在 session 创建 endpoint 末尾**：
```python
runtime_env_store.set(session_id, _compose_session_env(user_id, session_id))
```

**`_compose_session_env` 逻辑**：
```python
def _compose_session_env(user_id: str, session_id: str, sandbox_kind: str) -> dict[str, str]:
    # URL 推断：复用现有 host/sandbox/docker_utils.py 的 loopback 改写机制
    override = os.environ.get("BLADE_PUBLIC_API_URL")
    if override:
        url = override
    else:
        base = f"http://127.0.0.1:{settings.api_port}"
        if sandbox_kind == "docker":
            url = rewrite_loopback_for_docker(base)  # → http://host.docker.internal:8020
        else:
            url = base                                # local sandbox 直接用 loopback
    # Token 选第一个 active 且有明文的
    token = api_key_store.first_active_plaintext(user_id)
    env = {"BLADE_API_URL": url}
    if token:
        env["BLADE_API_TOKEN"] = token
    return env
```

**关键点**：
- Token "排名第一" = `ORDER BY created_at ASC LIMIT 1 WHERE revoked_at IS NULL AND plaintext IS NOT NULL`
- 存量用户的旧 token 因 plaintext 为 NULL 不会被选中；位置 B 兜底会为他们建新的
- URL 三段决策树：
  1. `BLADE_PUBLIC_API_URL` 环境变量显式覆盖（生产反向代理场景的运维兜底）
  2. docker sandbox → `host.docker.internal:{port}`（项目已配 `extra_hosts: {host.docker.internal: host-gateway}`，Linux/Mac/Win 都通）
  3. local sandbox → `127.0.0.1:{port}`
- `settings.api_port` 从现有 config（uvicorn 启动 port）读，不新增字段
- `rewrite_loopback_for_docker` 复用 `host/sandbox/docker_utils.py` 已有工具函数（或同模式新增一个轻量封装），不重新实现 docker 网络判断

### 3.4 CLI 命令矩阵（D-01, D-05）

纯 noun-verb，全部 cobra subcommand：
```
blade memory search <query>  [--scope ...] [--owner ...] [--topic ...] [--limit N]
blade memory list            [--scope ...] [--owner ...] [--topic ...] [--skill ...] [--limit N]
blade memory get <id>
blade memory write           --action <add|replace|append> --scope <user|biz_role|skill_comment>
                             --type <...> --content "..."
                             [--owner ...] [--target-id <id>] [--reason "..."] [--skill ...] [--topic ...]
blade version
```

全局 flag：`--json` / `--jq <expr>` / `--api-url` / `--api-token`。

不实现 resource 路径分发器，删去 `internal/cmd/resource.go`。

### 3.5 输出格式（D-06）

**默认文本**（示例 `blade /memories/42 get`）：
```
Memory #42
Type:    user_preference
Scope:   user
Owner:   user:abc123
Topic:   coding-style
Hits:    7
Updated: 2h ago
--
用户偏好使用 Python 3.12 和 UV...
```

**`--json`**：直接 JSON.MarshalIndent。

**`--jq <expr>`**：内嵌 gojq，对 JSON 结果应用表达式后再输出。**裁剪发生在 CLI 进程内，进入 agent context 的只有结果。**

何时该用 `--jq`：当智能体只关心 list 结果的某个字段时（如"我有哪些 topic"），不用 `--jq` 整条记忆 ≈ 40 token × 20 条 = 800 token 全进 context；用 `--jq '.[] | .topic' | sort -u` 只进 30 token。例：
```
blade memory list --json --jq '.[] | .topic' | sort -u
blade memory search "Python" --json --jq '.[] | {id, content}'
```

错误统一走 stderr：`error: <message>; hint: <action>`，退出码按 D-需求-2 验收 6 设置。

### 3.6 鉴权与配置

CLI 启动时按顺序读取：
1. `--api-url` / `--api-token` 显式 flag（最高优先级，调试用）
2. `BLADE_API_URL` / `BLADE_API_TOKEN` 环境变量
3. `~/.config/blade/config.yaml`（可选，给开发者机器用，v1 可不实现）

缺失任一项 → 立即报错并退出码 4。

## 4. 数据库设计

```sql
-- 迁移
ALTER TABLE user_api_keys ADD COLUMN plaintext TEXT NULL;

-- 新查询索引（可选优化，按 created_at 选第一条）
-- 现有 (user_id, revoked_at) 上的查询走主键即可，无需额外索引
```

无 memories 表改动（复用现有 schema）。

## 5. 测试策略

**Python 后端**：
- `tests/test_api_keys.py`：扩充用例验证 list/get 返回 plaintext；存量行返回 None
- `tests/test_auth_provisioner.py`（新增）：首次 provision 自动建 token；二次不重复建
- `tests/test_sessions.py`：session 创建后 RuntimeEnvStore 包含 BLADE_API_TOKEN+URL

**Go CLI**：
- `cli/internal/client/client_test.go`：env 解析、错误码映射
- `cli/internal/cmd/memory_test.go`：subcommand flag 解析
- `cli/internal/cmd/resource_test.go`：resource 路径 → HTTP method 映射
- `cli/internal/format/jq_test.go`：jq 表达式

**端到端**：
- 一个手动验证脚本：启动 server → 创建用户 → 列 token → 取第一个 → 设置 env → `blade memory search "test"` 看返回

## 6. 安全考虑

- Token 明文存储 = 与现有 OAuth refresh_token / 用户密码同安全等级。SQLite 文件本身的访问控制是唯一边界
- 沙盒内 token 是某具体用户的全权 token——若不同用户共享同一沙盒进程会越权。**假设当前沙盒按用户隔离**（待 Codex 确认）
- 列表 API 返回 plaintext 后，前端日志、浏览器历史可能泄漏——Codex 任务里需提示 web 端展示时不要主动复制到 URL 或 console

## 7. 文档分发（D-08）

**新增 skill：`skills/blade-cli/SKILL.md`**

格式参考其他 skill。`name`/`description` 字段需让语义搜索"记忆"/"memory"/"记住"/"忘记"/"召回"时能命中。内容覆盖：
- 完整命令矩阵（含每个 flag 含义）
- `scope` 三种取值的判断指南
- `write --action` 三种语义（add/replace/append）的判断指南
- 何时该用 `--jq`（带 token 节省对比）
- 常见错误码 → 修复动作

**系统提示词改动**：在 Memory Manager 相关提示词（或全局 system prompt）里加一行：
```
如需记录用户偏好/事实/角色心得，直接在 bash 里运行：
  blade memory write --action add --scope user --type preference --content "..."
完整用法见 blade-cli skill。
```

仅这一行常驻，详细文档按需召回。

## 8. 不在范围内（v1 不做）

- `blade login` / `blade whoami`（token 自动注入，无需手动登录）
- `blade memory disable` / `delete` / `update`（v1 仅 search/list/get/write）
- 通用 `blade api <path>` passthrough（先看 memory 试点效果再决定 v2 加）
- macOS / Windows 二进制（沙盒只跑 Linux，开发者机器可自行 `go build`）
- 配置文件 `~/.config/blade/config.yaml`（v1 仅环境变量）
- CI 集成 Go 编译（手动验证即可）
