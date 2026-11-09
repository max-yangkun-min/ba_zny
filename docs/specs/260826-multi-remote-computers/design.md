# 技术设计：多电脑协同（remote-computer）

## 1. 架构概览

### 1.1 和现有 daemon 链路的关系

现有链路一句话：`blade daemon connect` 用密钥连上 server 的 WebSocket，server 侧
`DaemonRegistry` 持有这条连接，`DaemonSandboxProvider` 把会话的文件与命令**整体**转发过去。
会话与机器是 1:1 的，绑定记在 `session_runtime.daemon_id`。

本设计**不动这条链路**，而是在它旁边加一条只对智能体开放的操作通道：

```mermaid
graph LR
  subgraph 主运行时
    A[智能体 agent loop] --> B[blade CLI]
  end
  B -->|REST + Bearer token| S[Server]
  S --> L[(session_computers 关联表)]
  S --> R[DaemonRegistry]
  R -->|已有 WebSocket RPC| C1[电脑 A]
  R -->|已有 WebSocket RPC| C2[电脑 B]
  S --> D[(daemon_instances)]
  W[内置 Web ChatInput] -->|REST| S
```

关键点：

- **复用现有 daemon 连接和 RPC**，一条新 daemon 协议都不加。用到的 RPC 全是现成的：
  `execute_command` / `prepare_execution` / `cancel_execution` / `read_file` / `write_file` /
  `list_dir` / `path_info` / `create_directory` / `remove_path` / `remove_directory` /
  `rename_path` / `copy_path` / `copy_directory`。
- **不调 `init_session`**。它只做 `mkdir ~/<agent 目录>/<session_id>` 并返回路径（`daemon.go:540`），
  是给 daemon-backed 会话当工作区根用的，远程操作链路不需要它；而且它用 `os.Mkdir` 而非
  `MkdirAll`，同一 session 调第二次直接报错，天然不适合放进「启动」。
- **远程机器上不留会话痕迹**。工作目录只在主运行时维护，远程只有一个锚点：那台机器的用户主目录。

### 1.2 路径锚点

`execute_command` / 文件类 RPC 传 `agent_access: true` 时，daemon 走 `resolveAgentPath`
（`daemon.go:1133`）：绝对路径原样用、相对路径拼 daemon 的 `workspace`，**不做根目录围栏**
（智能体的路径限制已在 #1446 取消，daemon 进程权限就是边界）。

本设计统一改成以**用户主目录**为锚点，因为它稳定可预期，而 daemon 的 `workspace` 取决于用户当初在哪个目录敲的
`blade daemon connect`：

- server 侧对每次调用显式补 `cwd` / `path`：相对路径一律拼成 `<home>/<相对路径>` 再下发。
- `home` 从库里的 `blade_home`（形如 `<home>/.blade`）取父目录得到，不需要新增列，也不需要实时问电脑。
- 智能体想去别处，传绝对路径即可——`info` 会把主目录、daemon 工作目录、允许根目录一起摊给它，让它自己决策。

## 2. 数据模型

### 2.1 新表 `session_computers`

放 `server/src/blade_agent/server/db_models.py`，与 `daemon_instances` 同层（同一个
`workspace/.sessions.db`，`DaemonStore` 与 `SessionRuntimeIndex` 用的也是它）。
这是 server 的编排概念，host 的 agent loop 不感知，所以不进 `host/db_models.py`。

```python
class SessionComputerRow(Base):
    __tablename__ = "session_computers"
    __table_args__ = (
        sa.PrimaryKeyConstraint("session_id", "daemon_id"),
        sa.Index("idx_session_computers_session", "session_id"),
        sa.Index("idx_session_computers_user", "user_id"),
    )

    session_id = sa.Column(sa.Text, nullable=False)
    daemon_id  = sa.Column(sa.Text, nullable=False)
    user_id    = sa.Column(sa.Text, nullable=False)   # 冗余，做隔离校验与按用户清理
    enabled    = sa.Column(sa.Boolean, nullable=False, server_default=sa.text("1"))
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)
```

设计取舍：

- **stop 用 `enabled=false` 而不是删行。** 前端勾选会来回切，软状态省掉删了再插；也留下
  「这个会话历史上用过哪些电脑」的痕迹，后面做聊天流提示时用得上。
- **不加外键。** 现有表之间也没有外键（`session_runtime` 同样没有），电脑被删除时按 `daemon_id`
  连带清理即可，靠 join 到 `daemon_instances` 判断有效性。
- **user_id 冗余存一份。** 校验隔离时不必先 join；用户注销时能一把删干净。

迁移：新增一个 alembic revision（`server/alembic/versions/`），`op.create_table` + 两个索引，
`_table_exists` 幂等保护，与 `a1b2c3d4e5f7` 同样的写法。

### 2.2 在线口径

不新增列、不改任何同步机制，只读现有 `daemon_instances.last_seen_at`：

```python
ONLINE_TTL_SECONDS = 90  # 心跳 30s（socketio_daemon.py:193），漏 3 拍算离线

def is_online(last_seen_at: str | None, now: datetime) -> bool:
    if not last_seen_at:
        return False
    return (now - datetime.fromisoformat(last_seen_at)).total_seconds() < ONLINE_TTL_SECONDS
```

顺带说明：现有 `/api/daemon/instances` 用 `DaemonRegistry.get()` 判断在线，那是**进程内内存状态**，
多副本部署下另一个副本上的 daemon 会被误判成离线。查库口径反而是正确的那一个。
本期**不改** `/api/daemon/instances` 的口径（那是设置页的既有行为，动它会牵出别的验证面），
只在新接口用查库口径；两处口径不一致这件事写进 tasks 的后续项。

### 2.3 「本会话可用」的推导

```
enabled(session, computer) =
    computer 是本会话主运行时                          → true（且不可停止）
    session_computers 有行且 enabled = true            → true
    其余                                               → false
```

主运行时判定：`SessionRuntimeIndex.get(session_id)`，`is_daemon_backed(runtime_type)` 且
`daemon_id == computer.id`。这条判定只写一处（`session_computer_store.py`），
server 与前端共用同一份结果，前端不重算。

## 3. 服务端

### 3.1 新模块

| 文件 | 职责 |
| --- | --- |
| `server/.../session_computer_store.py` | `session_computers` 表读写 + 在线判定 + 「本会话可用」推导 |
| `server/.../routes/remote_computers.py` | REST 路由 + 鉴权守卫 + daemon RPC 转发 |
| `server/alembic/versions/<rev>_session_computers.py` | 建表迁移 |

daemon RPC 的转发全部走已有的 `DaemonRegistry.send_request()`，不新建连接管理。

### 3.2 REST 接口

前缀 `/api/sessions/{session_id}/computers`。`{computer}` 段接受 label 或 `dmi_` id（见 3.4）。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/` | 列出全部电脑，带 `online` / `enabled` / `is_primary` |
| GET | `/{computer}` | 单台详情（查库，含 home / workspace / allowed_paths / runtimes） |
| PUT | `/{computer}/enabled` | body `{enabled: bool}`，启动或停止 |
| POST | `/{computer}/exec` | `{command, cwd?, timeout_sec?, env?, execution_id?}` |
| DELETE | `/{computer}/exec/{execution_id}` | 取消执行 |
| POST | `/{computer}/fs/list` | `{path}` → 目录项 |
| POST | `/{computer}/fs/stat` | `{path}` → exists / is_dir / size / canonical_path |
| POST | `/{computer}/fs/read` | `{path}` → `{content_base64, size}` |
| POST | `/{computer}/fs/write` | `{path, content_base64}` |
| POST | `/{computer}/fs/mkdir` | `{path}` |
| POST | `/{computer}/fs/remove` | `{path, recursive}` |
| POST | `/{computer}/fs/move` | `{source, target}` |
| POST | `/{computer}/fs/copy` | `{source, target, recursive}` |

为什么文件类用动词 POST 而不是一个通用的 `POST /rpc {method, params}` 直转：
通用转发确实最省代码，但会把 daemon 的内部协议变成对外 API 表面——以后想改 daemon RPC 就得考虑
外部兼容，而且生成不出有意义的 REST 类型。显式端点各自有固定入参，白名单天然收敛。

`enabled` 用 `PUT .../enabled` 而不是 `POST .../start|stop`：前端就是一个勾选框，
一个幂等的 PUT 正好对上，CLI 的 `start` / `stop` 映射成 `enabled: true|false`。

### 3.3 守卫链

每个端点统一走一个依赖：

```python
async def _guard(session_id, computer_ref, auth, *, require_enabled: bool, require_online: bool):
    session = _get_owned_session(engine, session_id, auth.user_id)  # 不存在 404 / 非本人 403
    computer = resolve_computer(computer_ref, auth.user_id)
    if computer is None:
        raise HTTPException(404, "电脑不存在")
    if require_enabled and not store.is_enabled(session_id, computer.id):
        raise HTTPException(403, "这台电脑尚未在本次会话中启动，先运行 start")
    if require_online and not is_online(computer.last_seen_at, now()):
        raise HTTPException(409, f"电脑「{computer.label}」当前离线")
    return session, computer
```

- `list` / `info`：`require_enabled=False, require_online=False`
- `PUT enabled`：`require_enabled=False, require_online=False`（离线也能登记，需求 2.2）
- `exec` 与全部 `fs/*`：两个都 True

跨用户隔离是平台安全不变量（CLAUDE.md），所以它在服务端强制，不靠提示词；
其余（该不该用哪台电脑、cwd 选哪儿）交给智能体判断。

### 3.4 电脑寻址

```python
def resolve_computer(ref: str, user_id: str) -> DaemonInstance | AmbiguousRef | None:
    instances = store.list_instances(user_id)
    if ref.startswith("dmi_"):
        return next((i for i in instances if i.id == ref), None)
    hits = [i for i in instances if i.label.casefold() == ref.casefold()]
    if len(hits) > 1:
        raise HTTPException(409, f"有 {len(hits)} 台电脑都叫「{ref}」，请改用 id：{...}")
    return hits[0] if hits else None
```

label 撞名不自动选一台——静默选错机器正是那种「不报错、只是安静地干错事」的缺陷。

### 3.5 传输上限：读写不对称，这不是笔误

| 方向 | 上限 | 常量 | 超限行为 |
| --- | --- | --- | --- |
| 读（daemon → server） | **12 MB** | 新增 `MAX_DAEMON_RPC_READ_SIZE` | 413，提示在那台机器上就地处理 |
| 写（server → daemon） | 32 MB | 复用 `MAX_DAEMON_RPC_FILE_SIZE` | 413 |
| exec 输出 | 沿用 daemon 现有行为 | — | 不变 |
| push/pull 文件数 | 500 | CLI 侧常量 | 开始前拒绝 |

> **写方向的上限不适用于会话工作区上传。** 上表的 32 MB 描述的是远程电脑
> `fs/write` 把整块 base64 塞进一条 RPC 的情形。#4335 之后，`POST /api/sessions/{id}/upload/`
> 对所有会话统一使用 1 GiB 单文件上限（`ba/internal/server/workspace_write.go` 的
> `maxUploadPerFile`），daemon 与本地会话一致：上传先 spool 到临时文件，再分块流式
> 转给 BSS，不再套用这条 32 MB 边界。daemon-backed 会话曾被这条边界误伤，导致
> 32 MiB 以上文件返回无说明的 413。

**为什么读比写小。** daemon → server 的 WebSocket 消息受 uvicorn `ws_max_size` 限制，默认
**16 MiB**，四个启动入口没有一个设过它（`docker/runtime/entrypoint.sh:76`、`start_server.sh:26`、
`scripts/run_server_in_linux_container.sh:112`、`server/cli.py:29`）。`read_file` 回的是整块
base64，膨胀 4/3，所以一个 32 MB 的文件会变成约 42.7 MB 的消息——超限后 uvicorn 以 1009 关连接，
**死的是整条 daemon 连接而不是那一个请求**：智能体看到的是「电脑离线」，随后 daemon 自己重连，
现场什么都不剩。12 MB × 4/3 = 16 MB，再留出 JSON 外壳的余量，是能安全回到 server 的最大值。

写方向没有这个天花板：Go 侧用的是 `websocket.DefaultDialer`，从未调用 `SetReadLimit`，
gorilla 默认不限制读入消息大小。所以写沿用既有的 32 MB 常量。

**这是仓库既有隐患，不是本设计引入的。** `read_daemon_file()`（`_session_daemon_files.py:46`）
的 docstring 写着 "symmetric RPC size boundary"，按 32 MB 放行——daemon-backed 会话下载
12 MB 以上的文件今天就会踩到。另外两处用这个常量的地方（`agent_board.py:1069`、
`_daemon_session_assets.py`）都是写方向，所以一直没暴露。修它不在本期范围，另开 issue。
**上述结论来自读代码，落地前先拿一个 20 MB 文件在 daemon 会话上实测一次 `read_daemon_file`。**

**不做分块。** 给 `read_file` / `write_file` 加 offset+length 会让老版本 daemon 收到
`unknown_method`，属于 CLAUDE.md 里要用户确认的兼容性变更，也要重建镜像里的 CLI。超限时的正确出路是
让智能体在那台机器上就地处理——`tar`、`split`、只取需要的那部分，本来就该在数据所在的机器上做。
上限判定一律先 `path_info` 拿大小再决定要不要取内容，绝不先读进来再判断。

## 4. CLI

新增 `builtin/clis/blade-cli/internal/cmd/remote_computer.go`（超过 ~400 行就按
`remote_computer_fs.go` / `remote_computer_sync.go` 拆开）。

```
blade remote-computer list                          列出电脑
blade remote-computer info    <电脑>
blade remote-computer start   <电脑>
blade remote-computer stop    <电脑>
blade remote-computer exec    <电脑> -- <命令>       --cwd --timeout --env
blade remote-computer ls      <电脑> [路径]
blade remote-computer stat    <电脑> <路径>
blade remote-computer cat     <电脑> <路径>
blade remote-computer write   <电脑> <路径>          从 stdin，或 --from <本地文件>
blade remote-computer mkdir   <电脑> <路径>
blade remote-computer rm      <电脑> <路径>          --recursive
blade remote-computer mv      <电脑> <源> <目标>
blade remote-computer cp      <电脑> <源> <目标>     --recursive
blade remote-computer push    <电脑> <本地> <远程>   --force
blade remote-computer pull    <电脑> <远程> <本地>   --force
```

- 会话 id 默认读 `BLADE_SESSION_ID`（沙盒里后端注入），`--session` 可覆盖，缺失时报配置错（退出码 4）。
- 认证复用 `internal/client`，它已经带 Bearer token，不要另起 http 调用。
- 全局 `--json` / `--jq` 沿用 root 的行为。
- `exec` 的退出码 = 远程退出码；本地失败按 `ExitCodeFor` 的既有分类。

`list` 的默认输出（`--json` 时给结构化）：

```
名字            在线    本会话可用   系统          最后在线
mac-studio      是      是（主）     darwin/arm64  刚刚
win-lab         是      是           windows/amd64 刚刚
old-thinkpad    否      否           linux/amd64   3 天前
```

### 4.1 exec 的取消

CLI 生成 `execution_id` 一起发出去，注册 SIGINT handler；收到中断就发
`DELETE .../exec/{execution_id}` 并以 130 退出。server 侧转成 daemon 的 `cancel_execution`。
这与 `DaemonSandboxProvider.execute_command` 已有的 prepare→execute→cancel 三段式一致。

### 4.2 push / pull 的差异判定

不新增 daemon RPC，用现有 `list_dir` + `path_info` 组合：

```
push <本地> <远程>:
  1. 本地递归遍历，得到 (相对路径, 大小) 列表；超过 500 个直接拒绝
  2. 远端对每个目录调 fs/list，得到已有文件的大小
  3. 逐个文件：目标不存在 → 传；大小不同 → 传；大小相同且未加 --force → 跳过
  4. 传之前按需 fs/mkdir 建目录；单文件走 fs/write
  5. 汇总 成功 / 跳过 / 失败，有失败则非零退出
pull 反向同理。
```

**这是 size-only 比对，不是内容比对**（相当于 `rsync --size-only`），因为 `list_dir` 只回
name / is_dir / size / created_at，没有 mtime 和 hash。同大小但内容不同的文件会被跳过——
`--force` 是逃生口，帮助文本里必须写清这个语义，别让智能体以为它是内容级同步。

要做到内容级增量就得给 daemon 加一个递归 manifest RPC（带 mtime + hash）。那会让老版本 daemon
收到 `unknown_method`，属于需要用户确认的兼容性变更，本期不做，列进后续项。

## 5. 前端

### 5.1 改动面

| 文件 | 改动 |
| --- | --- |
| `packages/agent-client/src/resources/computers.ts` | 新增：list / setEnabled + 状态判定 |
| `packages/agent-client/src/schemas/computer.ts` | 新增：REST 类型 |
| `packages/agent-client/src/index.ts` | 导出 |
| `apps/web/src/agent/components/chat/ConnectButton.tsx` | 「连接到我的电脑」从占位换成真实面板 |
| `apps/web/src/agent/components/chat/ComputerPickerPanel.tsx` | 新增：列表 + 勾选 |

### 5.2 三条硬约束

1. **判定逻辑只写一份，放 SDK。** 「这台电脑该显示成什么状态」（在线/可用/主运行时/离线可勾选）
   做成 `agent-client` 里的纯函数，内置 Web 只做样式与排版。#1597 的 bug 就是内置 Web 和 SDK
   各写一份判定、内置端加了个兜底把上游错误盖住造成的。本期 `agent-react` 不加 UI，
   但判定函数已经在 SDK 里，将来它要加时直接用同一份。
2. **`ConnectButton` 只能用 `agent/` 内部依赖。** 这棵树同时被 `browser-extension` 用
   `#blade-agent-ui` 别名编译，别名只映射 `src/agent/`，反向 import `@/components/` 会让扩展编译不过
   （该文件现有注释已写明）。新面板放在 `agent/components/chat/` 下，只用相对路径 import。
3. **必须走 `apiFetch`（`BladeClient` 薄封装）**，不能用原生 `fetch`——token 用户与 cookie 用户
   不一致时后端会按错的 user_id 处理，线上出过 403/404 事故。

### 5.3 交互

- 浮层里「连接到我的电脑」展开成列表：名字 + 在线圆点 + 勾选框。
- 勾选 → `PUT /{computer}/enabled`，成功后 invalidate 列表 query。
- 离线项：勾选框可用，右侧标「离线」灰字。
- 主运行时项：标「主运行时」，勾选框选中且 disabled。
- 空态：一行引导文案 + 跳设置页的链接（设置页已有下载 daemon 与密钥流程，不重复实现）。
- 移动端整个 `ConnectButton` 已是 `hidden md:flex`，本期不改这个断点。

## 6. 覆盖面自查结论

按 `coverage-scan` 过一遍：

- **REST 与 Socket.IO 是两条路径** → 本期只加 REST，Socket.IO 不加事件（聊天流提示本期不做）。
- **流式与历史两条通道** → 不产生任何聊天事件，两条通道都不受影响。这条是本仓库返工最多的缺陷类型，
  所以本期刻意把「聊天流里提示在哪台电脑操作」整个排除在外。
- **daemon 与 sandbox 两个运行时** → 会话本身可能跑在沙盒，也可能是 daemon-backed。
  两种情况下 `blade remote-computer` 都要能用：CLI 拿的是 `BLADE_API_URL` + token，
  daemon-backed 会话里同样注入（`DaemonSandboxProvider.execute_command` 会补 `BLADE_API_URL`）。
  两种运行时都要测。
- **启动恢复不经过路由**（`app.py`）→ 本表无运行期状态，重启无需恢复。
- **生成的 REST 类型** → `cd web/packages/agent-client && pnpm gen:types:check` 要跑通。
- **两个 SDK** → `agent-kit-python` 本期不加（Python SDK 没有电脑概念的消费者）。
- **提示词与 Skill 里写死的工具名** → 新增内置技能里的命令名要和 CLI 实际命令一致。
- **电脑被删除** → `DELETE /api/daemon/instances/{id}` 连带删 `session_computers` 里该
  `daemon_id` 的行。**注意这是卫生问题不是正确性问题**：列表由 `daemon_instances` 驱动渲染
  （`build_views` 遍历 instances，links 只是查表），所以指向已删除电脑的残留行根本不会被读到，
  不会变成幽灵项。设计初稿把它写成正确性缺陷是错的。
- **会话被删除 / rewind** → 同理，孤儿行不会被读到（每次读都要先拿到一个存在且属于本人的会话）。
  所以**不去逐个追会话删除的入口**——那正是「逐入口打补丁」的反面教材。留待后续做一次按
  session 存在性的批量清理即可。

## 7. 测试策略

### Python

- `session_computer_store` 单测：启停幂等、主运行时恒可用、按 daemon_id / session_id 清理、
  在线阈值边界（89s 在线、91s 离线、`last_seen_at` 为空）。
- 路由单测：跨用户 404、未启动 403、离线 409、label 撞名 409、`dmi_` id 命中。
- daemon RPC 转发用假 registry（不起真 WebSocket），断言下发的 method 与 params 形状。
- 全部用 `tmp_path` 建库，默认离线，适合 `loadfile` 并行；不用 sleep 等状态，
  在线阈值用注入的 `now` 而不是真实时钟。

### Go

- 命令解析与参数校验（缺 `BLADE_SESSION_ID`、`--` 后无命令、路径参数缺失）。
- 输出格式：文本表格与 `--json` 两条路径。
- push/pull 差异判定用 `httptest` 假 server：新增 / 大小不同 / 大小相同跳过 / `--force` 覆盖 /
  部分失败的汇总与退出码 / 超过 500 文件拒绝。

### 前端

- SDK 状态判定纯函数单测（四种组合）。
- 面板渲染：空态、离线标注、主运行时禁用。

### 手动验证

两台机器各跑一个 `blade daemon connect`，一个会话里同时 start 两台，各跑一条 `exec` 与一次
`push` + `pull`；再把其中一台断开，验证列表 90 秒内翻成离线、操作返回 409。
沙盒会话与 daemon-backed 会话各走一遍。

## 8. 安全考虑

- 跨用户隔离在服务端强制（需求 9），不依赖提示词——它属于 CLAUDE.md 列的四类平台安全不变量。
- 「未 start 不能操作」是本 feature 的授权语义：用户在 Web 上取消勾选，等于收回这次会话对那台机器的手。
- 远程电脑执行的是**用户自己机器上的任意命令**，权限边界就是 daemon 进程的权限——
  这与现有 daemon-backed 会话完全一致，本期没有扩大边界，只是让一个会话能同时碰多台。
- 电脑 label 来自 hostname，是用户可控字符串：输出到终端表格时要防终端转义注入，
  渲染前剥掉控制字符。
- 传输上限（3.5）同时是拒绝服务面的保护。

## 9. 交付拆分

按可交付的用户价值拆，不按架构层拆（架构层拆会制造「另一层没跟上」）：

| PR | 用户价值 | 主要文件数 |
| --- | --- | --- |
| 1 | 能看见电脑、能选电脑：表 + 迁移 + list/info/start/stop 的 REST 与 CLI | ~7 |
| 2 | 能操作电脑：exec + 文件子命令 | ~5 |
| 3 | 能搬文件：push / pull | ~3 |
| 4 | 用户能在输入框里勾选 | ~5 |
| 5 | 智能体知道这个能力：内置技能 | 1 |
