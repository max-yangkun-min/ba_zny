# 工作流并入 Skill：固定流程（flows/*.yaml）

## 结果与边界

工作流不再是独立资源，而是 skill 的一种执行形态：skill 目录里的 `flows/<name>.yaml`。`flows/main.yaml` 存在时，技能主体就是这个固定流程（纯流程技能，`/` 菜单和商店打 ⚡）；只有其他名字的流程时，顶层仍是普通技能，正文写「运行流程 `name`」时按名字调用（混合型）。产品界面上不再有「工作流」一词。

这套改动由五个 PR 组成，必须一起合：

| PR | 层 | 内容 |
|---|---|---|
| #3215 | Python server/host、agent-client | 流程文件解析与校验、`prepare_flow` + `/internal/runner/workflow-prepare`、child-spec 认内置技能、拆掉旧版工作流（harness/快照/回调/develop-workflow）、SDK 从历史重建时间线 |
| #3225 | Go runner、Go 投影 | `workflow:run` 的逐步执行、`workflow_step` 落史与直播、HistoryReducer 挂回所属工具调用 |
| #3224 | agent-react / Web | `/` 菜单 ⚡、执行块并入助手回合、has_flow |
| #3226 | Web、Python 校验路由 | 技能编辑器「可视化」显示流程（只读），写入时校验，技能测试会话的技能根 |
| #3227 | Web、Python 校验路由 | 人工编辑模式（画布 + 表单），完成前用后端规则校验 |

非目标：子智能体内再跑固定流程（子注册表排除 `workflow:run`，避免无界递归）；daemon 会话（明确拒绝）；流程中途问人（`AskUserQuestion` 在流程子智能体里不可用）。

## 执行路径

```mermaid
sequenceDiagram
  participant M as 模型
  participant R as Go runner
  participant P as Python server
  participant S as 沙盒
  M->>R: workflow:run(skill_id, flow, inputs)
  R->>P: POST /internal/runner/workflow-prepare
  P->>P: 定位技能 → 读并校验 flows/<flow>.yaml → 绑定技能就位 → 校验输入
  P-->>R: 校验过的步骤树（命令已展开为 BLADE_STEP_* 引用）、ctx、env
  loop 每一步
    R->>S: command：在会话工作区执行，引用值经环境变量
    R->>R: agent：派子智能体（child-spec，不继承父对话摘要）
    R->>R: 终态写 workflow_step（写锁内发布直播事件，与 seq 同序）
  end
  R-->>M: [workflow] 行 + result
```

- Python 不再执行流程：`WorkflowToolProvider` 只提供工具定义（与 fork 一致）。流程校验只有 Python 一份；Go 只按步骤树执行。
- 技能定位顺序：会话技能根 → 会话可用的内置技能（与 child-spec 同一份）→ 按需 `use_hub_skill`。未安装或无权访问时，在起跑前报错。
- 输入：缺必填参数、出现未声明的参数名，都在起跑前报错；`null` 当作没传；非字符串值按 JSON 序列化，和默认值的写法一致。

## 不变量

1. **起跑前拒绝**：流程文件不合法、引用的技能不可用、输入不合法时，不执行任何步骤（不留副作用）。
2. **注入面在 shell 层关闭**：命令里的 `{{id}}` 按引号上下文编译成 `"${BLADE_STEP_id}"`，值只走环境变量，不进命令文本。`$( )` 内部按括号深度判断边界；算术展开 `$(( ))` 和 heredoc 正文里的引用直接拒绝（前者加引号 dash 会报错，不加引号值会被当成算式求值；后者引号会变成数据）。
3. **有界**：文件 256KiB、逐级 O_NOFOLLOW 读取（运行时、编辑器校验和 skill-flow-check 走同一条路）；步骤总数 64、并行分支 8 条；单个值 64KiB（按字节，UTF-8 边界安全，小于执行通道的 100KiB）；一条命令引用的值合计 512KiB；单步 300 秒，整条 1 小时。
4. **严格 schema**：每种步骤只认自己的字段，输入参数只认 name/description/default/required，拼错的字段一律拒绝。
5. **历史即真相**：每步终态写一条 `workflow_step`（done/error/cancelled，带 seq/log_seq）；刷新后 HistoryReducer 把它挂回所属的 `workflow:run` 调用，SDK 按 seq 排回直播顺序。直播日志带 step_id，并行分支的输出归到各自的卡片。
6. **中断与失败分开**：执行通道断开、停止未确认、步骤记录写失败，都按中断处理（结束记录写 cancelled，不写外层 tool result）；普通失败写 error。

## 安全

- 流程文件在沙盒可写树上，发布侧（bh）的校验不能当作已信任；运行时是唯一的校验点。
- 编辑器的 `skill-flow-check` 只经过有上限、不跟链接的读取，不走通用文件读取接口；预检之后才换进来的链接同样会被拒绝。
- 技能测试会话的待测技能名来自 frontmatter，复制前检查目标路径在技能根内。

## 测试策略与验收证据

- Python：`tests/test_skill_flows.py`（解析校验、命令展开的各种引号/括号/算术/heredoc 情形、`prepare_flow` 的拒绝路径、路径规范化不在事件循环上）、`tests/test_internal_runner.py`（workflow-prepare 契约、展开不在事件循环上、child-spec 内置技能）、`tests/test_authoring_validation_routes.py`（校验路由、换链接 TOCTOU）。
- Go：`ba/internal/runner/loop/workflow_test.go`（顺序/并行/choice/end、取消、超时、记录写失败、环境合计上限、字节上限）、`ba/internal/host/projections/workflow_step_test.go`。
- Web：`WorkflowRunBlock`、`skill-suggestions`、`flow-model` / `flow-draft` / `SkillFlowEditor` 测试。
- 端到端：集成分支 `dev/skill-flows-e2e` 出 dev 镜像部到 226，用 codex-verify 三组任务验证（纯流程技能、混合型、编辑器）。

## 回滚

五个 PR 需要一起回滚。旧版独立工作流（v2 resources、harness）已经删除，回滚后会恢复旧代码，但其间产生的 `workflow_step` 历史条目，旧前端会当作未知种类忽略，不影响读取。
