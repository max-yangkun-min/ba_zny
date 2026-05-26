# 需求文档

## 简介

在 Solution 中引入业务角色（BizRole）和会话启动配置快照（SessionSetup）。

Solution 表示一类业务问题的模板，例如“产品开发”“军事研判”“法务审查”。BizRole 表示该 Solution 下的业务角色，例如“产品经理”“UI/UE”“前端开发”“情报席”“气象席”。用户创建 Session 时先选择 Solution，再从自己在该 Solution 下可用的 BizRole 中选择一个角色。系统读取该 BizRole 的目录协议配置，生成本次会话的 SessionSetup 快照，Session 后续运行只依赖这份快照。

核心链路：

```text
Solution + BizRole -> RoleSetup(template) -> SessionSetup(snapshot) -> Session(instance)
```

示例：

```text
Solution: 产品开发

BizRole: 前端开发

RoleSetup:
  - 加载前端开发相关 skills
  - 注入前端实现规范 prompt
  - 执行初始化脚本

用户从“产品开发”进入，创建 Session 时选择“前端开发”
系统把该 BizRole 的 RoleSetup 解析成 SessionSetup
Session 后续按 SessionSetup 运行
```

本需求不改变 Casdoor 和 skill_registry 的职责边界：Casdoor 继续只负责登录身份；skill_registry 继续只负责技能分发、安装、搜索和下载，不承载 BizRole 主模型。

## 关键决策

- **D-01 Solution 包含 BizRole**：Solution manifest 增加 BizRole 列表。BizRole 是 Solution 内部的业务角色，不是权限角色，也不是 Casdoor role。
- **D-02 BizRole 不改名**：沿用 `BizRole` 命名，因为角色既包括“情报席、气象席”，也包括“开发者、PM、UI/UE”等通用业务职责。
- **D-03 RoleSetup 走目录协议**：BizRole 的 prompt、skills、初始化脚本等能力配置沿用现有 Solution 目录协议，不把大段 prompt 或 script 放入 JSON/YAML 字段。
- **D-04 SessionSetup 是快照**：创建 Session 时从选中 BizRole 的 RoleSetup 解析生成 SessionSetup 快照；Session 后续不实时追随 BizRole 目录变化。
- **D-05 一个 Session 只能绑定一个 BizRole**：用户创建 Session 时只能选择一个 BizRole；一个用户可以在不同 Session 中选择不同 BizRole。
- **D-06 Solution manifest 升级为 v2**：新增 `manifest_version` 字段。未声明 `manifest_version` 的旧 manifest 按 v1 解析；显式声明 `manifest_version: 2` 时支持 BizRole。
- **D-06a v3 后续升级**：`docs/specs/260526-solution-role-manifest-v3/` 已将 BizRole 运行配置迁移到 `roles/<role_id>/role.yaml`；v2 继续兼容读取但不再作为新增配置目标。
- **D-07 旧 Solution 映射为 default BizRole**：v1 Solution 或 v2 中未声明 BizRole 的 Solution 自动兼容为单个隐式 `default` BizRole，RoleSetup 来源为 Solution 根目录。
- **D-08 admin 本地治理**：admin 身份存 blade-agent 本地数据库，不依赖 Casdoor role。环境变量命中优先；没有环境变量且系统没有 admin 时，首个成功登录用户成为 admin；admin 可以提升其他用户为 admin。
- **D-09 用户角色池按 Solution 配置**：admin 可以显式配置某个用户在指定 Solution 下可选的 BizRole 白名单。
- **D-10 未配置角色池默认开放**：如果 admin 没有为某个用户配置某个 Solution 的 BizRole 白名单，则该用户默认可以选择该 Solution 下全部 BizRole。
- **D-11 单角色自动选择**：创建 Session 时，如果用户最终可选 BizRole 只有一个，系统自动选中该 BizRole 并跳过选择 UI。

## 需求

### 需求 1 - Solution 中定义 BizRole

**用户故事：** 作为 Solution 开发者，我想在一个 Solution 下定义多个 BizRole，以便同一类业务问题可以面向不同业务角色提供不同的启动配置。

#### 验收标准

1. 当 Solution manifest 声明多个 BizRole 时，系统应该能读取并展示这些 BizRole。
2. 当 Solution manifest 显式声明 `manifest_version: 2` 时，系统应该按 v2 schema 解析 BizRole；当 manifest 未声明版本时，系统应该按 v1 兼容解析。
3. 当某个 BizRole 的 id 为 `frontend` 时，系统应该按约定从 `roles/frontend/` 读取该 BizRole 的 RoleSetup。
4. 当 BizRole 缺少必需字段时，系统应该在 Solution 加载阶段给出明确错误。
5. 当 Solution 未声明 BizRole 时，系统应该自动生成一个隐式 `default` BizRole，其 RoleSetup 来源为 Solution 根目录。
6. 当 Solution 声明 BizRole 时，每个 BizRole 的 id 应该在该 Solution 内唯一。
7. BizRole manifest 不应该包含 `path` 字段；RoleSetup 目录由 `roles/<biz_role_id>/` 约定得到。
8. _关联决策：D-01, D-02, D-03, D-06, D-07_

### 需求 2 - 从 BizRole 生成 SessionSetup

**用户故事：** 作为终端用户，我希望创建 Session 时选择一个业务角色后，系统自动准备该角色需要的技能、提示词和初始化脚本，以便进入会话后立即按该角色工作。

#### 验收标准

1. 当用户创建 Session 并选择某个 BizRole 时，系统应该读取该 BizRole 的 RoleSetup。
2. 当 Session 创建成功时，系统应该生成 SessionSetup 快照，并将其与 Session 绑定。
3. 当 BizRole 的 RoleSetup 后续发生变化时，已有 Session 应该继续使用创建时生成的 SessionSetup 快照。
4. 当用户恢复历史 Session 时，系统应该使用 SessionSetup 快照恢复运行上下文，而不是重新读取最新 RoleSetup。
5. 当 SessionSetup 生成失败时，Session 创建应该失败，并向前端返回明确错误。
6. _关联决策：D-03, D-04_

### 需求 3 - Session 选择 BizRole 的约束

**用户故事：** 作为终端用户，我希望每个 Session 有明确的业务角色，以便会话运行上下文稳定且容易理解。

#### 验收标准

1. 当用户创建 Session 时，系统应该要求最终选择一个 BizRole。
2. 当用户在某个 Solution 下只有一个可选 BizRole 时，系统应该自动选择该 BizRole，并跳过 BizRole 选择 UI。
3. 当用户在某个 Solution 下有多个可选 BizRole 时，系统应该展示选择 UI，并要求用户选择一个 BizRole。
4. 当 Session 创建完成后，系统不应该允许在该 Session 内切换 BizRole。
5. 一个用户可以在不同 Session 中选择不同 BizRole。
6. _关联决策：D-05, D-11_

### 需求 4 - admin 判断规则

**用户故事：** 作为系统管理员，我希望系统有明确的 admin bootstrap 规则，以便无需外部权限系统也能完成首轮治理。

#### 验收标准

1. 当当前登录用户的 user_id 或 email 命中环境变量 `BLADE_ADMIN_USER_IDS` 或 `BLADE_ADMIN_EMAILS` 时，系统应该认定该用户为 admin，并在本地 admin 表中记录来源为 `env`。
2. 当环境变量未命中且本地 admin 表为空时，系统应该将首个成功登录用户设为 admin，并记录来源为 `bootstrap`。
3. 当本地 admin 表已经存在 admin 时，系统不应该再自动提升后续登录用户为 admin。
4. 当当前用户存在于本地 admin 表时，系统应该认定该用户为 admin。
5. admin 可以提升其他用户为 admin。
6. 系统不应该允许删除最后一个 admin。
7. Casdoor role 不参与 admin 判断。
8. _关联决策：D-08_

### 需求 5 - admin 配置用户 BizRole 白名单

**用户故事：** 作为 admin，我想配置某个用户在某个 Solution 下可以使用哪些 BizRole，以便控制用户创建 Session 时的可选角色池。

#### 验收标准

1. 当 admin 配置用户 BizRole 时，系统应该先选择用户，再选择 Solution。
2. 系统应该展示该 Solution manifest 中定义的全部 BizRole。
3. admin 可以勾选该用户在该 Solution 下允许使用的 BizRole，并保存为白名单。
4. 保存后的白名单语义为 `user_id + solution_id -> allowed_biz_role_ids`。
5. 白名单中的 BizRole 必须来自目标 Solution manifest。
6. 非 admin 用户不应该能够配置其他用户的 BizRole 白名单。
7. admin 不通过该界面编辑 RoleSetup 目录内容。
8. _关联决策：D-09_

### 需求 6 - 未配置白名单时默认开放全部 BizRole

**用户故事：** 作为普通用户，我希望在 admin 未配置我的角色池时仍能使用 Solution，以便早期试用和小团队协作不被权限配置阻塞。

#### 验收标准

1. 当用户创建 Session 并选择 Solution 时，系统应该查询该用户在该 Solution 下是否存在 BizRole 白名单配置。
2. 如果存在白名单配置，用户只能选择白名单中的 BizRole。
3. 如果不存在白名单配置，用户默认可以选择该 Solution 下全部 BizRole。
4. 如果 Solution 下全部 BizRole 只有一个，系统应该自动选择该 BizRole。
5. 如果用户最终没有任何可选 BizRole，系统应该阻止创建 Session，并说明用户没有可用业务角色。
6. _关联决策：D-10, D-11_

### 需求 7 - Casdoor 与 skill_registry 边界

**用户故事：** 作为系统维护者，我希望 BizRole 不污染现有身份和技能分发边界，以便架构职责清晰。

#### 验收标准

1. Casdoor 继续只作为登录身份来源，不存储 BizRole 主模型。
2. skill_registry 继续只负责技能分发、安装、搜索、下载，不存储 BizRole 主模型。
3. blade-agent 调 skill_registry 时继续沿用现有 token 透传与安装范围语义。
4. 如果未来 BizRole 影响默认技能或推荐技能，应该在 blade-agent 的 Solution/BizRole 层解析，最终仍落到现有 skill_registry 契约。
5. _关联决策：D-01, D-08_
