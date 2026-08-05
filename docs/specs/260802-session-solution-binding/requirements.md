# 需求文档

## 简介

#1460 的多轮 review 证明，`solution_id` 实际承载了三种不同事实：正式来源、包内 manifest 身份、会话 UI/运行时投影。把它直接替换成只包含 builtin/Hub 的 `SolutionRef`，会让 SDK 临时上传和 Studio 草稿丢失 manifest 身份；继续保留字符串旁路，又会重新引入来源歧义。

本期改为建立统一的 `SessionSolutionIdentity`：正式来源与会话实际运行 ID 分开命名，但作为一个会话身份对象读写。正式来源仍只有 BA 内置与 Hub 两种；临时上传不是第三种正式来源，而是没有正式来源的会话快照。

## 关键决策

- **D-01 正式来源与会话身份分离**：`SolutionRef` 只表达 builtin/Hub；`SessionSolutionIdentity.solution_id` 表达会话实际运行的 manifest ID。
- **D-02 单一会话身份对象**：领域层使用 `SessionSolutionIdentity(solution_id, source_ref)`，不得分别传递两个松散字段。
- **D-03 三种合法会话状态**：builtin 为 `source_ref=builtin` 且不复制源码；Hub 为 `source_ref=hub` 且持有不可变快照；临时上传/草稿为 `source_ref=null` 且持有不可变快照。
- **D-04 现有 ID 不是来源**：REST/SDK 的 `solution_id` 直接来自 `identity.solution_id`，供现有 SDK、历史列表和前端路由无感使用；业务代码不得用它判断来源。
- **D-05 Hub 新会话无缓存**：每次普通创建都从 Hub 下载、校验并固化到该会话；不得回退 BA 公共目录或旧会话快照。
- **D-06 显式创建命令**：Engine 的 Solution 生命周期只处理一个判别联合输入，区分“按正式引用解析最新版”与“使用已加载快照”；兼容参数必须在入口立即转换，不得进入后续分支。
- **D-07 自动迁移一次完成**：升级时把旧会话转换为 identity；能证明 Hub 坐标则恢复 Hub ref，不能证明则保留为 snapshot-only，不伪造来源。
- **D-08 SDK 用户无感**：既有 `solution_id="org/name"`、JS `solution:{id}`、Python `ExistingSolutionRef` 和临时文件上传调用继续有效。
- **D-09 筛选语义结构化**：正式来源筛选使用 `SolutionSourceFilter(ref)`，历史/临时快照兼容筛选使用 `SolutionManifestIdFilter(manifest_id)`；存储层不得再接收含义不明的筛选字符串。
- **D-10 Replay 恢复完整运行状态**：replay 必须复制来源会话的完整 Skill 快照；非内置方案同时复制 Solution 快照并保持冻结，内置方案读取当前镜像包，并将平台托管的 Prompt 与 Skill 原子升级到当前 BA 版本。不得下载 Hub 最新版本或退化为默认方案。
- **D-11 归档携带完整运行状态**：会话与项目归档必须导出会话 Skill 快照，非内置方案还必须导出 Solution 快照；无覆盖导入时，非内置方案按归档运行状态恢复，内置方案自动升级到当前 BA 版本；显式 Hub 覆盖则丢弃归档绑定并读取最新版。
- **D-12 重绑定先落盘后更新身份**：Studio reset 等已有会话重绑定必须先完整暂存并校验 Solution、Skill 和 setup，再替换持久快照，最后更新会话 identity；失败时保留旧绑定。
- **D-13 完整快照统一出口**：任何从已有会话派生、恢复或导出的入口必须通过 Engine 的完整运行快照 API；消费端不得自行拼接 Solution/Skill 目录或重新解释来源。内置历史会话在每个 BA 进程首次恢复时，自动把平台托管的 Prompt 与 Skill 升级到当前镜像版本，同时保留 Workspace、历史和非托管 Skill；失败必须回滚。

## 需求

### 需求 1 - 统一会话 SolutionIdentity

**用户故事：** 作为平台开发者，我想让会话用一个有不变量的身份对象表示 Solution，以便来源、快照和展示身份不会再次混淆。

#### 验收标准

1. 当会话使用内置方案时，系统应保存 builtin `SolutionRef`，且 manifest ID 必须等于内置名称。
2. 当会话使用 Hub 方案时，系统应保存 Hub `SolutionRef` 和相同 canonical manifest ID，并持有会话快照。
3. 当会话来自 SDK 临时上传或 Studio 草稿时，系统应保存 `source_ref=null` 和 manifest ID，并持有会话快照。
4. 当 identity 的字段组合违反上述不变量时，系统应在领域边界拒绝写入。
5. 当业务逻辑需要判断来源时，系统应只读取 `identity.source_ref`，不得解析 `identity.solution_id` 中的斜杠。

### 需求 2 - Hub 新会话始终读取最新版本

**用户故事：** 作为 Hub Solution 用户，我想让每次新建会话立即使用最新发布版本，以便发布更新后无需等待 BA 缓存。

#### 验收标准

1. 当按 Hub ref 普通创建会话时，系统应为该请求下载 Hub 当前包。
2. 当下载或校验失败时，系统应终止创建，不得使用任何 BA 本地旧副本。
3. 当多个请求并发创建同一 Hub 方案时，每个请求应使用独立暂存目录。
4. 当创建成功时，系统应把该次下载固化为不可变会话快照；后续 Hub 更新不得改变已有会话。
5. 当使用内置方案时，系统应读取镜像内置目录且不访问 Hub。

### 需求 3 - 临时上传与草稿保持完整能力

**用户故事：** 作为 SDK 或 Studio 用户，我想继续直接上传临时 Solution，以便无需先发布到 Hub 就能运行和调试。

#### 验收标准

1. 当 SDK 上传临时 Solution 文件时，系统应从 manifest 得到 ID，创建 snapshot-only identity，并返回相同 `solution_id` 投影。
2. 当 Studio 创建草稿测试会话时，系统应创建 snapshot-only identity。
3. 当 snapshot-only 会话出现在历史列表、深链或重启恢复中时，系统应继续进入其 Solution UI/运行时布局。
4. 当 snapshot-only 会话被用于“按正式来源新建”时，系统应拒绝，并提示发布到 Hub 后使用 `组织/名称`，或继续使用临时上传入口。

### 需求 4 - 创建、恢复、Replay 与 Import 语义明确

**用户故事：** 作为用户，我想让不同会话操作遵守稳定的版本语义，以便不会意外刷新或降级方案。

#### 验收标准

1. 当普通创建收到正式 ref 时，系统应解析 builtin 或获取 Hub 最新版本。
2. 当恢复已有会话时，非内置方案应读取该会话快照；内置方案应读取当前镜像包并自动升级平台托管的 Prompt 与 Skill；两者都不得访问 Hub。
3. 当 replay 会话时，系统应复制来源 identity 和 Skill 快照；非内置方案复制 Solution 快照，内置方案读取当前镜像包并自动升级平台托管内容；不得访问 Hub。
4. 当 import 未指定目标 ref 时，非内置方案应恢复归档 Solution 与 Skill 快照；内置方案应保留归档中的 Workspace、历史和非托管 Skill，并自动升级到当前镜像版本；不得访问 Hub。
5. 当 import 显式指定目标 ref 时，系统应重新绑定目标最新版本，且归档内的 setup、Solution 和 Skill 文件不得覆盖新绑定；仅在来源 ref 与目标 ref 相同的情况下保留 BizRole。
6. 当归档声明非内置 Solution 但缺少 Solution 或 Skill 快照时，系统应在创建任何项目数据前拒绝恢复，并明确提示从原会话重新导出或在会话导入时选择 Hub 最新方案。
7. 当 Studio reset 更新已有测试会话时，系统应先校验并替换持久 Solution、Skill 与 setup 快照，再更新 identity；任一步失败都不得留下新旧状态混合的会话。
8. 当 Solution App 从 snapshot-only 会话创建新项目会话时，系统应复制来源会话的完整运行快照；当来源是 builtin 或 Hub 时，仍应按正式来源创建并读取当前最新版。

### 需求 5 - 持久化与一次性迁移

**用户故事：** 作为升级用户，我想让历史会话自动迁移且只迁移一次，以便升级后可以无感继续使用。

#### 验收标准

1. 当新会话落库时，系统应原子写入包含 `solution_id` 和 `source_ref` 的 identity JSON。
2. 当旧会话有完整 Hub 坐标证据时，迁移应生成 Hub identity，并规范化快照 manifest。
3. 当旧会话只有 basename 但有快照时，迁移应生成 snapshot-only identity，历史会话仍可打开、回放和导出。
4. 当旧会话只有 basename 级全局目录副本时，迁移不得把它当作 Hub 来源证据或会话快照，因为该目录无法证明组织坐标。
5. 当迁移无法确定正式来源且没有可用快照时，系统应保留历史记录，并在尝试运行时给出可执行的重新上传/发布指引。
6. 当迁移完成后，后续启动不得重复扫描旧字段或旧目录。

### 需求 6 - SDK 与 Web 无感兼容

**用户故事：** 作为 SDK/Web 使用者，我想保持现有调用和导航行为，以便服务端架构调整不要求同步改业务代码。

#### 验收标准

1. 当 JS SDK 继续传 `{solution:{id:"org/name"}}`、`solution_id` 或临时 files 时，系统应保持成功。
2. 当 Python SDK 继续传 `ExistingSolutionRef`、`solution_id` 或 `PreparedSolutionAsset` 时，系统应保持成功。
3. 当 Server 返回 SessionInfo 时，应返回结构化 `solution_ref`，并继续返回 `identity.solution_id`。
4. 当 Web 为 Hub ID 构造 URL 时，应统一编码为单路径段；路由入口统一解码。
5. 当用户传入非内置 bare name 作为正式来源时，系统应返回 4xx，并明确建议发布到 Hub 使用 `组织/名称`或改用临时上传。
6. 当用户发布 Studio 草稿时，系统应在上传产物中把 manifest ID 规范为所选 `组织/名称`；Hub 仍应拒绝坐标与产物 manifest ID 不一致的包，用户无需手工编辑草稿 ID。
6. 当列表按正式 Hub 来源筛选时，系统应只返回绑定该 Hub ref 的会话，不得混入同 manifest ID 的临时上传会话。
7. 当列表使用兼容 `solution_id` 筛选时，系统应同时支持正式来源会话和 snapshot-only 会话。

### 需求 7 - 会话技能快照独立

**用户故事：** 作为历史会话用户，我想让自定义方案保持创建时版本，同时让 BA 内置方案随 BA 无感升级，以便重启后既能继续运行，也不会永久缺少平台新能力。

#### 验收标准

1. 当创建 Solution 会话时，系统应在创建事务中校验并复制 imported、local 和 private Skill 到会话运行目录。
2. 当服务重启恢复非内置 Solution 会话时，恢复不得依赖可变的全局 SkillRegistry。
3. 当非内置会话技能快照缺失或损坏时，系统应明确报错，不得静默改用同名全局 Skill。
4. 当恢复、replay 或导入内置 Solution 会话时，系统应从当前镜像原子更新 Prompt 与平台托管 Skill，保留 Workspace、历史和非托管 Skill；更新失败时恢复原状态。
5. 当会话或项目导出包含 Solution 会话时，系统应先取得完整运行快照；任何必需目录缺失、文件不可读或被导出规则剪枝都应使导出失败，不得生成无法导入的成功归档。

## 非目标

- 不改造 Studio `prod_solution_id` 业务实体。
- 不把临时上传注册成第三种正式来源。
- 不为未知未来来源设计通用插件协议。
- 不把 Layout 编译产物当作 Solution 来源缓存；内容相同的构建产物复用仍可保留。
