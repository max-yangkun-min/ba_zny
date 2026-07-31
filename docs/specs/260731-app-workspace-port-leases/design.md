# 技术设计

## 架构概览

端口池继续负责“用户拥有哪十个原样映射端口”，新增项目端口租约负责“这十个端口当前由哪个项目服务使用”。两层职责分离：

```mermaid
flowchart LR
    P[用户端口池<br/>10 个原样映射端口] --> L[项目端口租约]
    L --> A[blade port acquire/list]
    L --> C[全文提示词快照]
    L --> R[项目应用预览登记]
    R --> U[右侧「应用」入口]
    U --> E[应用体验<br/>原生预览+页面圈选]
    U --> B[测试过程<br/>BrowserMirror]
```

## 数据模型

新增 `app_dev_port_lease`：

| 字段 | 说明 |
|---|---|
| `id` | 主键 |
| `host_id` | 物理宿主机分区，与端口池一致 |
| `scope_kind` / `scope_id` | `session:<草稿会话>` 或 `project:<项目>` |
| `runtime_user_id` | 实际持有持久沙盒端口块的用户 |
| `service_name` | `frontend`、`backend` 等规范化服务名 |
| `host_port` | 原样映射端口，等于 container port |
| `preview_path` | 可空；非空时表示已登记的主入口路径 |
| `acquired_at` | 最近一次显式申请时间，用于保护刚申请但尚未监听的租约 |
| `created_at` / `updated_at` | 时间 |

唯一约束：

- `(host_id, scope_kind, scope_id, runtime_user_id, service_name)`：同一 scope 服务只有一个租约。
- `(host_id, runtime_user_id, host_port)`：同一用户在同一宿主机的端口只能属于一个服务。

租约不追踪 PID，也不承担进程生命周期事务。申请和查询通过当前会话的沙盒 runtime 读取 `/proc/net/tcp` 与 `/proc/net/tcp6`，只解析 `LISTEN` 状态的容器内真实监听端口。探测失败时安全报错，不退化为宿主发布端口 TCP 探测。

申请时在 PostgreSQL 使用 advisory transaction lock、在单进程内使用共享锁。同 scope 同服务并发申请先返回既有租约；不同服务并发由锁串行。优先使用没有租约且没有监听的端口。仅当端口池耗尽时，才回收无监听且超过 60 秒启动保护期的旧租约，并同时清空旧预览；这样不会在智能体刚申请、尚未来得及启动时被另一个项目抢走。

## 服务归属与权限

服务端通过 `AgentBoardStore.get_by_session(session_id)` 得到项目；没有项目时使用草稿会话 scope；通过 SessionIndex 得到 `runtime_user_id`。`acquire`、`list` 和预览登记使用 owner-only 会话鉴权，不允许 shared reader 或其他项目成员消耗会话属主端口。

执行 `blade project create` 后，同一运行用户的草稿租约在事务中转移到新项目 scope。若目标项目已有同名服务租约则拒绝保存并保持原租约，不静默覆盖。

本期 daemon runtime 明确返回 409。持久 Docker 沙盒继续使用用户既有十端口块。

## API 与 CLI

新增会话作用域 API，避免客户端提交项目或用户身份：

```text
GET  /api/sessions/{session_id}/ports
POST /api/sessions/{session_id}/ports/acquire
```

申请体：

```json
{"service": "frontend"}
```

响应包含：

```json
{
  "service": "frontend",
  "port": 21003,
  "env_var": "BLADE_FRONTEND_PORT",
  "access_url": "http://host:21003",
  "reused": true
}
```

CLI：

```text
blade port list
blade port acquire frontend
```

CLI 从 `BLADE_SESSION_ID` 确定会话。服务名仅允许小写字母、数字和短横线；环境变量转换为 `BLADE_<SERVICE>_PORT`，其中短横线替换为下划线。归一化后冲突的服务名拒绝申请。

预览登记改为：

```text
POST /api/sessions/{session_id}/preview-url
{"url": "http://访问主机:21003/"}
```

保留 `blade ui --url ... --preview` 的调用形态。服务端收到 URL 后按端口反查当前 scope 租约并只写 `preview_path`；命不中租约则拒绝。CLI 不增加第二次反查请求。历史 `preview.json` 不再作为 App Dev 读取来源。

## 提示词

新增端口快照视图，避免继续把所有端口称为“可用端口”：

```text
assigned_to_project
available
occupied_by_other_project
unregistered_listener
```

由于提示词构建不能阻塞执行引擎执行沙盒命令，常规提示词快照以租约表为准；`acquire` 执行实时沙盒监听探测并拥有最终决定权。无租约监听只在 `blade port list` 的实时结果中呈现。

提示词按用户要求展示十个端口的已分配、可申请和已占用快照。环境变量是智能体启动命令内的约定：`acquire` 返回变量名和值，智能体自行以内联环境变量或启动参数传递，平台本期不注入全局环境。

提示词结构通过所有构建入口保持一致：

- 正常聊天；
- engine runtime；
- fork/子智能体；
- token count。

`sandbox.ports` 保留物理映射语义，并在每个端口上附加 `state`、`service` 与 `env_var`。非 App Dev 和 daemon runtime 不注入这组端口工作流信息。

## 预览读取

Session REST 中保留 `preview_url` 这个传输字段，但 App Dev 的值在每次读取时根据 active session 对应 scope 的最新服务租约动态投影，不读取会话目录中的历史 `preview.json`。`AppDevPreviewPanel` 因而无需维护第二套状态，同一项目、同一运行用户的多个会话能看到同一个应用入口，草稿会话也可以在保存项目前预览。

端口被其他 scope 取得时，旧租约必须先被判定为无监听后回收；回收删除含 `preview_path` 的整条旧租约。旧 scope 随后显示未启动，不解析历史 URL。

项目成员读取另一个成员拥有的 active session 时，预览解析固定使用该 session 属主的租约。probe 与 preview proxy 使用 readable-session 鉴权，但端口白名单仍按 session 属主校验；申请和登记保持 owner-only。

## 统一应用入口

`RightPanel` 保持一个 `app` 入口，其内部使用分段控件：

- `experience`：`AppDevPreviewPanel`，保留 selection bridge。
- `test`：`BrowserMirror`，仅在浏览器能力可用时出现。
- `access`：列出当前应用已经登记的访问地址，不展示其他项目的端口。

不改 browserd 协议。普通聊天继续保留原 `browser` tab；软件工厂内浏览器自动跳转映射到统一应用入口的 `test` 分段，并同步处理未读徽标、URL 页签参数和历史 tab id 回退。

## 安全考虑

- 项目和会话身份全部从服务端认证上下文解析。
- 申请端口必须属于当前运行用户端口块。
- 预览登记不能接受非租约端口。
- 项目成员不能读取其他用户端口的具体进程信息；提示词只标记“其他项目占用”。
- 不自动杀进程或回收仍可访问的端口。

## 输入形态与明确行为

| 输入形态 | 行为 |
|---|---|
| Factory V3 项目普通会话 | 支持 |
| 同项目 headless/worker 会话 | 支持，按会话运行用户共享租约 |
| 未加入项目的 App Dev 草稿会话 | 支持 session scope，保存项目时转移 |
| 非 App Dev 普通会话 | 明确报错 |
| daemon runtime | 明确报错 |
| 历史裸 `preview_url` | 不支持、不迁移 |
| 已有监听但无租约 | `list` 标异常，`acquire` 跳过 |

## 测试策略

- Store：幂等申请、并发唯一性、不同项目冲突、释放后复用。
- Server：会话归属、成员权限、daemon 拒绝、无租约监听、预览登记校验。
- CLI：list/acquire 输出、缺少 session、错误传播。
- Prompt：四个构建入口、已分配/可申请/占用状态、环境变量和规则文案。
- Web：统一应用入口、空态、原生圈选保留、浏览器能力条件渲染。
- 回归：Session REST 类型、流式与历史聊天不受影响、沙盒重启后租约解析。

## 不做什么

- 不增加端口守门进程。
- 不包装开发服务器命令。
- 不修改后台任务与沙盒回收策略。
- 不为历史预览地址增加兼容分支。
- 不修改 BrowserMirror/browserd 选区能力。
