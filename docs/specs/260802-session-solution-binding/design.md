# 技术设计文档

## 复盘结论

#1460 的根本问题不是某个缓存删除不彻底，而是身份模型错误：

- `SolutionRef` 是“从哪里获取正式方案”的身份，只能是 builtin 或 Hub。
- `solution.yaml.id` 是“这个已加载包如何自报身份”的 manifest ID。
- 会话快照是“这次会话实际运行哪一份内容”的不可变事实。
- `solution_id` 还是现有 SDK、历史列表和 Web 路由依赖的兼容投影。

这四者不能继续共用一个可空字符串，也不能把后三者全部塞进 `SolutionRef`。

## 领域模型

```python
@dataclass(frozen=True, slots=True)
class BuiltinSolutionRef:
    source: Literal["builtin"]
    name: str

@dataclass(frozen=True, slots=True)
class HubSolutionRef:
    source: Literal["hub"]
    org: str
    name: str

SolutionRef = BuiltinSolutionRef | HubSolutionRef

@dataclass(frozen=True, slots=True)
class SessionSolutionIdentity:
    solution_id: str
    source_ref: SolutionRef | None
```

`SessionSolutionIdentity` 构造时保证：

- builtin ref：`solution_id == source_ref.name`。
- Hub ref：`solution_id == f"{source_ref.org}/{source_ref.name}"`。
- `source_ref=None`：表示受控临时输入或无法证明来源的历史快照；必须存在会话快照。

`Solution` 表示已经解析的包内容；会话来源判断只读取 `SessionSolutionIdentity.source_ref`。目录名使用独立 `package_name`；REST/SDK 的 `solution_id` 直接投影 `identity.solution_id`。

## 会话创建命令

领域层不再使用 `solution_id` 与 `session_solution` 两个互斥可选参数：

```python
@dataclass(frozen=True)
class CreateWithLatestSolution:
    solution_ref: SolutionRef

@dataclass(frozen=True)
class CreateWithSolutionPackage:
    solution: Solution
    solution_identity: SessionSolutionIdentity

@dataclass(frozen=True)
class CreateFromSessionSnapshot:
    solution: Solution
    solution_identity: SessionSolutionIdentity
    skill_snapshot_root: Path

SessionSolutionInput = (
    CreateWithLatestSolution
    | CreateWithSolutionPackage
    | CreateFromSessionSnapshot
)
```

- REST/SDK 正式 `solution_id` 在传输边界转换为 `CreateWithLatestSolution`。
- SDK 临时上传和 Studio 草稿转换为 `CreateWithSolutionPackage`，在创建时固化当前可见 Skills。
- replay、无覆盖的会话导入和项目会话导入都转换为 `CreateFromSessionSnapshot`。非内置方案携带归档 Solution 并保持冻结；内置方案从当前镜像解析 Solution，并在创建时把平台托管 Skill 升级到当前版本；两者都携带来源会话的 Skill 快照，以保留非托管内容。
- Agent Board/Prod Agent 等持久配置只允许正式 `SolutionRef`，不允许 snapshot-only identity。

已有会话只通过 `Engine.get_session_solution_snapshot(session_id)` 暴露完整运行快照。该方法统一恢复 Solution、校验 BizRole 对应的 Skill 树，并返回 `CreateFromSessionSnapshot`。replay、会话导出、项目导出以及 Solution App 从临时会话派生都依赖这一入口，不再分别检查 `session-solution/`、`session-skills/` 或 `solution_id`。

## 生命周期

```mermaid
flowchart TD
    A[创建输入] --> B{输入类型}
    B -->|Builtin ref| C[读取镜像内置包]
    B -->|Hub ref| D[请求独占目录下载 Hub 最新包]
    B -->|Package input| E[使用受控已加载包]
    B -->|Session snapshot| M[解析归档或内置 Solution 并复制 Skill 快照]
    D --> F[校验 manifest ID 等于 org/name]
    C --> G[建立 identity]
    F --> G
    E --> G
    M --> G
    G --> H[创建会话并同步 Skill]
    H --> I{是否内置}
    I -->|是| J[只持久化 identity]
    I -->|否| K[持久化不可变 Solution 快照]
    J --> L[Prompt/UI/Fork/历史]
    K --> L
```

Hub 暂存目录只活到会话快照完成；没有 BA 级 Hub 源码缓存。下载方法把暂存目录的所有权交给创建命令，创建命令无论在角色校验、Skill 同步还是落库阶段失败都统一释放它，只有会话快照提交成功后才结束所有权。已有会话恢复只读自己的快照。内置方案只读镜像。

会话与项目导出把运行目录中的 Skill 树写入归档专用的 `.blade/session-skills/`。无覆盖导入统一生成 `CreateFromSessionSnapshot`：非内置方案读取并保留归档 Solution 与 Skill；内置方案读取当前镜像包，在临时目录中移除上一版已登记的平台托管 Skill、同步当前 Prompt/Skill，再通过完整性校验。未登记为平台托管的 Skill 与 Workspace、历史保持不变。项目导入分为两个阶段：准备阶段只处理归档中实际存在的 `sessions/`，完成内置升级或完整加载非内置 Solution，并校验其 BizRole 与 Skill 内容；所有会话通过后，提交阶段才创建项目、写文件和恢复会话。`include_sessions=false` 的归档没有会话准备项，因此不会误校验仅用于展示的 `board_sessions.json`。显式指定 Hub 方案的会话导入不读取归档快照，并在解压历史文件时保护新创建的 `session-setup.json` 与 `session-solution/`；只有归档 identity 的结构化 `source_ref` 与覆盖 ref 相等时才继承 BizRole，manifest 字符串相等不构成来源证据。项目中的 snapshot-only 会话链接直接保留已恢复 identity 的 manifest ID，只有会被复用于未来新建会话的 Agent/Task 配置才要求正式来源。

Studio reset 不再由路由分别更新内存字典、setup、Skill 和数据库。Engine 先在同文件系统的临时目录完整复制并校验新 Solution 与 Skill，随后用可回滚的目录切换替换持久快照，原子写 setup，最后更新 `SessionSolutionIdentity`；任何失败都恢复旧目录和 setup。内存绑定只在持久状态提交成功后更新，因此重启前后读取同一份包。

内置 Solution 的正常会话以当前镜像为源码。每个 BA 进程首次恢复某个会话时，在临时目录复制现有 Skill 树，移除 `.sources.json` 中登记的上一版平台托管路径，同步当前角色的 local/imported/private Skill，校验后切换目录并更新 setup Prompt；任一步失败都恢复旧 Skill 与 setup。旧版清单没有托管路径记录时不删除既有目录，只覆盖当前同名平台 Skill 并补写记录，因此兼容历史归档且不误删用户 Skill。

项目导出先通过完整快照 API 做领域校验，再以严格模式写入 metadata 与 Skill 目录。严格模式明确区分可选工作区文件和必需的 Solution metadata/Skill 快照；必需目录缺失、文件不可读、符号链接或被忽略规则剪枝都会终止导出，避免返回表面成功但无法恢复的归档。

Web 中所有 `/sol/:solutionId` 路由统一通过 `solutionRouteSegment()` 编码 canonical ID，Hub 的 `org/name` 始终占用一个路径段；业务页面不得直接把 ID 插入 URL。

## 持久化

SessionIndex 增加单列 `solution_identity_json TEXT NULL`，原子保存完整身份：

```json
{"solution_id":"acme/expense-review","source_ref":{"source":"hub","org":"acme","name":"expense-review"}}
```

snapshot-only 的 `source_ref` 为 `null`。旧 `solution_id` 物理列只作为一次性迁移输入，业务查询和新写入不再使用。查询统一使用 identity codec 生成的稳定 JSON，不存在两列漂移问题。

查询输入同样使用判别联合，避免字符串参数重新混淆语义：

```python
SolutionSourceFilter(source_ref)  # 只匹配这个正式来源
SolutionManifestIdFilter(solution_id)  # 兼容匹配相同 manifest ID 的全部身份
```

Server 的 `solution_registry_id` 只构造前者；旧 `solution_id` 只构造后者。SessionIndex 不再接收裸筛选字符串。

`SessionInfo` 暴露：

```python
solution_identity: SessionSolutionIdentity | None
solution_ref: SolutionRef | None       # identity.source_ref 的兼容投影
solution_id: str | None                # identity.solution_id 的兼容投影
```

`.blade/session-setup.json` 写入 `solution_identity` 和 BizRole。非内置会话同时持久化 `.blade/session-solution/`。

## 一次性迁移

迁移证据优先级：

1. 旧 setup 中的结构化 identity/ref。
2. 旧 `solution_registry_id`（裸 `solution_id` 即使包含斜杠也不是来源证据）。
3. 内置名称。
4. 会话快照 manifest。

结果：

- 能证明 Hub：Hub ref + canonical manifest ID + 会话快照。
- 内置：builtin ref + builtin manifest ID，无需快照。
- 只有本地快照：`ref=None` + 快照 manifest ID。
- 没有可运行内容：保留历史记录；运行时返回明确修复指引。

对最后一种情况，迁移仍把旧 ID 写入 snapshot-only identity，绝不清空后落入 `general_chat`；缺少快照由恢复路径明确报错。
旧 BA 全局目录只按 basename 存放，无法证明组织坐标，也可能已被同名 Hub 包覆盖，因此迁移明确不读取它。快照 manifest 即使形如 `org/name` 也只证明包自报 ID，不能证明 Hub 来源。

迁移使用 schema version 标记，只执行一次。项目归档导入用同一 codec 迁移 Agent 配置、任务和 Board 会话；无法从归档恢复 bare name 的正式来源时拒绝导入，不产生半可用项目。

## Skill 独立性

创建阶段仍使用全局 SkillRegistry 校验 imported skill，并复制到会话 runtime skill root。创建完成后：

- Solution 快照恢复只验证 manifest、角色、本地 skill 引用和冲突。
- imported skill 可用性从会话 skill snapshot 验证，不查询全局 registry。
- 缺失会话 skill 时明确报告会话快照损坏，不回退同名全局 skill。
- replay 对非内置方案复制来源 runtime skill root，不重新解析全局 SkillRegistry；内置方案则升级到当前 BA 自带版本，并在 `.sources.json` 记录平台托管路径以支持后续增删改。
- Solution App 创建新会话时，Hub/builtin 来源仍走 `CreateWithLatestSolution`；只有 snapshot-only 来源使用 `solution_snapshot_session_id` 转换为 `CreateFromSessionSnapshot`，不会把形如 `org/name` 的草稿误当成 Hub 包。

## API、SDK 与 Web

正式新 wire 字段使用结构化 `solution_ref`，JS SDK 也直接公开这一类型。服务端和 SDK 兼容 adapter 继续接受旧调用的 `solution_id`，并在入口立即转换：

- 内置名称 → builtin ref。
- 完整 `org/name` → Hub ref。
- 其它 bare name → 422，提示发布到 Hub 或临时上传。

SessionInfo response 同时返回：

```json
{
  "solution_ref": {"source":"hub","org":"acme","name":"expense-review"},
  "solution_id": "acme/expense-review"
}
```

snapshot-only response 为 `solution_ref:null`，但保留 `solution_id`，因此旧 SDK 与 Web 路由继续工作。Web 对 `/sol/:solutionId/` 统一使用 `encodeURIComponent`/decode helper。

Web 的当前方案选择使用 `SessionSolutionSelection` 判别联合，不再维护含义相近的可空 ID：正式方案分支持有 `solutionRef`，临时方案分支持有 `snapshotSessionId`，历史兼容分支只能筛选旧会话、不能创建或导入。会话列表、新建会话和导入会话共享同一个选择对象，因此 snapshot manifest ID 不会再被提升为 Hub/builtin 来源。

直接打开正式 Solution App 时，页面通过结构化 `solution_ref` 读取最新 `ui.json`：内置方案读取镜像，Hub 方案下载到请求独占目录，响应构造完成后立即释放。该读取不写入 BA Registry，也不形成跨请求缓存；来源会话入口仍读取会话自己的不可变快照。

Studio 草稿的 manifest ID 可以是临时 bare name。发布动作根据用户选择构造结构化 Hub ref，并只在待上传 ZIP 的 `solution.yaml` 中写入 canonical `org/name`；Hub 入库仍严格验证包坐标与 manifest ID 相等。这样不会把 Hub 发布规则泄漏成要求用户手工修改草稿文件的操作步骤。

## 覆盖面审计

### 调用入口

- REST 创建与 Socket.IO chat 启动。
- JS SDK declarative/低层创建、Python SDK、headless。
- SDK 临时 asset、Studio 草稿测试。
- replay、session import、project import。
- Agent Board task/bootstrap、Prod Agent/Workspace。
- 启动恢复、fork、token count。

### 消费方

- SessionIndex、setup snapshot、Engine session-local cache。
- Prompt、Skill、init、fork、memory、BizRole。
- REST/bridge 投影、会话筛选。
- ChatRouteBridge、`getSessionRoute`、Solution Runtime/Layout、历史列表。
- JS/React/Python SDK schema。

`prod_solution_id` 是独立业务实体，明确排除。

### 已确认输入形态

- builtin：支持。
- Hub 完整 `org/name`：支持。
- 临时上传/草稿 snapshot：支持，但没有正式 ref。
- 历史 basename + 快照：支持为 snapshot-only。
- 正式创建 bare name：明确拒绝。
- 项目持久配置 bare name 且归档无法恢复 org：明确拒绝。

当前 worktree 没有可采样的 `.sessions.db` 或 `session-setup.json`；本次输入形态来自 main 的 schema、测试夹具和 #1460 review 暴露的真实入口。实现前会继续以测试夹具作为迁移样本，不读取其他 worktree 的用户数据。

## 失败与回滚

- Hub 下载、manifest 校验、Skill 同步、identity 落库或快照复制任一步失败，回滚整个新会话。
- 临时目录始终清理。
- 导入在写 Agent Board 记录前完成坐标恢复与歧义检查。
- 重启恢复不访问 Hub；快照损坏返回明确错误。
- 并发新建同一 Hub 方案互不共享可变目录。

## 测试策略

本地不跑全量测试，只跑按入口分组的定向测试；完整测试交给 CI：

1. Identity 不变量、codec、DB 往返和筛选。
2. builtin/Hub/snapshot-only 三种创建与投影。
3. Hub 每次下载、并发隔离、失败无回退。
4. 重启、fork、prompt、UI、SkillRegistry 删除后的恢复。
5. replay/session import/project import 与一次性迁移。
6. Web 路由与 JS/Python SDK 兼容 payload。
