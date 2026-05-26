# 技术设计文档

> 与 [requirements.md](./requirements.md) 配套使用，决策编号 D-XX 沿用需求文档定义。

## 1. 架构概览

### 1.1 核心模型

```text
Solution + BizRole -> RoleSetup(template) -> SessionSetup(snapshot) -> Session(instance)
```

- `Solution`：解决一类业务问题的模板，例如产品开发、军事研判、法务审查。
- `BizRole`：Solution 下的业务角色，例如产品经理、UI/UE、前端开发、情报席、气象席。
- `RoleSetup`：BizRole 目录协议解析前的模板配置，包含 prompt、skills、初始化脚本等来源。
- `SessionSetup`：创建 Session 时从 RoleSetup 解析出的快照，后续 Session 运行只依赖该快照。
- `Session`：用户创建的会话实例，一个 Session 只能绑定一个 BizRole。

### 1.2 用户与角色池

```text
User
  └── UserBizRoleWhitelist (optional)
        └── solution_id -> allowed_biz_role_ids
```

admin 可以为用户配置某个 Solution 下的 BizRole 白名单。如果没有配置白名单，则该用户默认可以使用该 Solution 下全部 BizRole。

创建 Session 时：

```text
用户选择 Solution
  ↓
系统读取 Solution 下全部 BizRole
  ↓
系统读取 user_id + solution_id 的白名单
  ↓
存在白名单：可选 BizRole = 白名单
不存在白名单：可选 BizRole = Solution 全部 BizRole
  ↓
可选数量 = 1：自动选择
可选数量 > 1：展示选择 UI
  ↓
选中 BizRole -> 生成 SessionSetup -> 创建 Session
```

### 1.3 admin 判断

```text
输入：
  - 当前登录用户 User
  - 本地 admin 表
  - BLADE_ADMIN_USER_IDS / BLADE_ADMIN_EMAILS

判断：
  1. user_id 或 email 命中环境变量
       -> admin，写入本地表 source=env
  2. 否则，如果本地 admin 表为空
       -> admin，写入本地表 source=bootstrap
  3. 否则，如果用户存在于本地 admin 表
       -> admin
  4. 否则
       -> 非 admin
```

admin 表是 blade-agent 本地数据，不依赖 Casdoor role。

## 2. Solution 目录协议扩展

> 更新：`docs/specs/260526-solution-role-manifest-v3/` 已将 BizRole 运行配置升级为
> `manifest_version: 3`。v3 中 `solution.yaml.roles` 只保留 role id 列表，
> 每个 BizRole 的版本、layout、初始消息、prompt、init 和技能引用由
> `roles/<role_id>/role.yaml` 与同目录文件承载；v2 仅作为历史兼容读取。

### 2.1 多 BizRole Solution

建议 manifest 表达：

```yaml
manifest_version: 2
id: product-dev
name: 产品开发
version: 0.1.0
description: 面向产品需求、设计、研发协作的解决方案
roles:
  - id: pm
    name: 产品经理
  - id: uiue
    name: UI/UE
  - id: frontend
    name: 前端开发
  - id: backend
    name: 后端开发
```

目录结构：

```text
solutions/
  product-dev/
    solution.yaml
    roles/
      pm/
        AGENTS.md.j2
        init/run.sh
        skills/
      uiue/
        AGENTS.md.j2
        init/run.sh
        skills/
      frontend/
        AGENTS.md.j2
        init/run.sh
        skills/
```

`manifest_version: 2` 表示启用 BizRole schema。未声明 `manifest_version` 的旧 manifest 按 v1 兼容解析。

每个 `roles/<role-id>/` 目录沿用现有 Solution 目录协议。manifest 只保存 role 元数据，不内联 prompt/script，也不提供 `path` 字段。RoleSetup 目录由约定生成：

```text
RoleSetup directory = <solution_root>/roles/<biz_role_id>/
```

### 2.2 旧 Solution 兼容

未声明 `roles` 的旧 Solution 自动映射为：

```yaml
roles:
  - id: default
    name: 默认角色
```

因此旧目录不需要迁移：

```text
old-solution/
  solution.yaml
  AGENTS.md.j2
  init/run.sh
  skills/
```

加载后语义等价于：

```text
旧 Solution = Solution + default BizRole
```

## 3. 数据模型

### 3.1 BizRole 模型

```python
@dataclass(frozen=True)
class BizRole:
    id: str
    name: str
    setup_dir: Path
    description: str = ""
```

`BizRole.id` 只要求在同一个 Solution 内唯一。全局唯一标识使用：

```text
solution_id + biz_role_id
```

### 3.2 Solution 模型扩展

```python
@dataclass(frozen=True)
class Solution:
    id: str
    name: str
    version: str
    description: str = ""
    roles: tuple[BizRole, ...] = ()
```

如果 manifest 未声明 roles，加载器补齐 `default` BizRole。

`manifest_version` 规则：

- 缺省：按 v1 兼容解析，不要求 roles。
- `manifest_version: 2`：按 v2 解析，允许声明 roles。
- 其他版本：加载失败，并提示不支持的 manifest version。

`skill_tools_enabled` 是所有 manifest 版本都支持的可选兼容字段，默认 `true`；不需要为了启用或禁用 Skill 工具链升级 `manifest_version`。

### 3.3 admin 表

建议在现有用户数据库中增加：

```sql
CREATE TABLE IF NOT EXISTS user_admins (
    user_id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    created_at TEXT NOT NULL
);
```

`source` 可取：

```text
env | bootstrap | manual
```

### 3.4 用户 BizRole 白名单

建议增加：

```sql
CREATE TABLE IF NOT EXISTS user_biz_role_whitelist (
    user_id TEXT NOT NULL,
    solution_id TEXT NOT NULL,
    biz_role_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, solution_id, biz_role_id)
);
```

这张表只表示“admin 显式配置过的允许角色”。如果某个 `user_id + solution_id` 没有任何记录，语义是默认允许该 Solution 下全部 BizRole。

### 3.5 SessionSetup 快照

SessionSetup 用于保存创建 Session 时解析出的角色启动配置。第一版可以优先使用 session metadata 或独立表，具体取决于当前 SessionIndex 的持久化边界。

建议字段：

```text
session_id
solution_id
biz_role_id
setup_snapshot_json
created_at
```

`setup_snapshot_json` 保存解析后的结构化结果，例如最终可见 skills、渲染前/后的 prompt 来源、初始化执行结果摘要、role path 等。实现时应避免把敏感 token 写入快照。

## 4. 创建 Session 流程

### 4.1 前端流程

```text
1. 用户选择 Solution
2. 前端请求该 Solution 下当前用户可选 BizRole
3. 如果只有一个 BizRole，前端自动带上该 biz_role_id 创建 Session
4. 如果有多个 BizRole，前端展示选择 UI
5. 用户选择一个 BizRole
6. 前端调用创建 Session API
```

建议 API 请求：

```json
{
  "solution_id": "product-dev",
  "biz_role_id": "frontend"
}
```

### 4.2 后端流程

```text
POST /api/sessions
  ↓
校验 solution_id 存在
  ↓
解析当前用户对该 Solution 的可选 BizRole
  ↓
校验 biz_role_id 在可选范围内
  ↓
读取 BizRole 目录协议，形成 RoleSetup
  ↓
解析 RoleSetup，生成 SessionSetup 快照
  ↓
创建 Session，并绑定 solution_id / biz_role_id / session_setup
```

如果未传 `biz_role_id`：

- 可选 BizRole 只有一个：后端可以自动选中。
- 可选 BizRole 多于一个：返回 4xx，提示前端需要用户选择。
- 可选 BizRole 为空：返回 403 或 400，提示没有可用业务角色。

### 4.3 运行流程

Session 创建后：

```text
ChatOrchestrator
  ↓
读取 SessionSetup
  ↓
按 SessionSetup 构建 prompt / skills / init 结果上下文
  ↓
执行后续 LLM loop
```

运行期不重新读取最新 RoleSetup，保证历史 Session 稳定。

## 5. admin 配置流程

### 5.1 admin 提升流程

```text
admin 打开用户管理
  ↓
选择用户
  ↓
点击“设为管理员”
  ↓
写入 user_admins(user_id, source="manual")
```

取消 admin 时：

```text
检查当前 admin 数量
  ↓
如果只剩一个 admin：拒绝
  ↓
否则删除 user_admins 记录
```

### 5.2 用户 BizRole 白名单配置

```text
admin 打开用户管理
  ↓
选择用户
  ↓
选择 Solution
  ↓
系统列出该 Solution manifest 中全部 BizRole
  ↓
admin 勾选允许使用的 BizRole
  ↓
保存 user_biz_role_whitelist
```

保存策略：

- 如果 admin 保存了至少一个 BizRole，则该用户在该 Solution 下只能选择这些 BizRole。
- 如果 admin 清空该 Solution 下所有显式记录，应明确产品语义：
  - 推荐：表示“恢复默认开放全部 BizRole”。
  - 如果未来要表达“禁止该用户使用此 Solution”，需要新增显式 deny 语义，不复用空白名单。

## 6. API 草案

### 6.1 查询 Solution 与 BizRole

```http
GET /api/solutions
```

返回每个 Solution 的基础信息和 roles。

```http
GET /api/solutions/{solution_id}/biz-roles
```

返回当前用户对该 Solution 可选的 BizRole。admin 可以通过 query 参数查看指定用户：

```http
GET /api/solutions/{solution_id}/biz-roles?user_id=...
```

### 6.2 admin

```http
GET /api/admin/users
POST /api/admin/users/{user_id}/admin
DELETE /api/admin/users/{user_id}/admin
```

### 6.3 用户 BizRole 白名单

```http
GET /api/admin/users/{user_id}/solutions/{solution_id}/biz-roles
PUT /api/admin/users/{user_id}/solutions/{solution_id}/biz-roles
```

PUT body:

```json
{
  "biz_role_ids": ["frontend", "uiue"]
}
```

### 6.4 创建 Session

扩展现有创建 Session API：

```json
{
  "solution_id": "product-dev",
  "biz_role_id": "frontend"
}
```

## 7. 安全与边界

- admin 判断只使用本地 admin 表和环境变量，不信任前端传入字段。
- `BLADE_ADMIN_USER_IDS` / `BLADE_ADMIN_EMAILS` 只用于提升已通过认证的用户。
- 不允许删除最后一个 admin，避免系统失去治理入口。
- BizRole 白名单校验必须在后端完成，前端选择 UI 只用于体验。
- SessionSetup 快照不应该保存 access token、refresh token 或其他敏感凭证。
- Casdoor 不保存 BizRole 主模型；skill_registry 不保存 BizRole 主模型。

## 8. 测试策略

- Solution manifest 解析测试：多 role、缺字段、重复 role id、旧 Solution default role 兼容。
- admin 判断测试：env 命中、首个用户 bootstrap、已有 admin 后不再自动提升、manual admin。
- admin 删除测试：禁止删除最后一个 admin。
- 白名单测试：存在白名单时只返回白名单角色；不存在白名单时返回全部角色。
- Session 创建测试：单角色自动选择、多角色未传 `biz_role_id` 返回需要选择、传入无权限 role 返回错误。
- SessionSetup 快照测试：RoleSetup 修改后已有 Session 不变。
