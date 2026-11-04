# 蓝图数据结构（v0.1）

> 实现：`shared/blueprint.ts`（类型、示例蓝图、`deriveBaton`、`validateBlueprint`）；测试：`tests/blueprint.test.ts`。

> 目标：让对话生成的东西**可以被运行时执行**，而不只是生成几页 UI。蓝图是对话与工作台之间唯一的契约。

## 1. 一句话

一份蓝图描述：这个岗位处理哪些**事项**、事项按什么**我方步骤**往前走、每一步助手做什么、哪一步必须人拍板、卡在**对方**的哪个角色上、页面从哪里取数。

## 2. 顶层结构

```ts
interface Blueprint {
  id: string;
  name: string;              // 华东销售
  position: string;          // 岗位 id / 名称
  version: number;           // 发布版本，每次合入 +1
  status: 'draft' | 'trial' | 'published' | 'retired';
  memberCount: number;       // 下发人数
  source: {                  // 从哪段对话来
    conversationId: string;
    authorId: string;
    description: string;     // 用户原话
    confirmedAt?: string;
  };
  capability: Capability;    // 图 1：事项 / 规则 / 技能 / 连接 / 页面
  flow: Flow;                // 图 2 + 图 3：我方步骤 + 对方决策链
  probability?: ProbabilityModel;
  createdAt: string;
}
```

`Capability` 回答“用什么干活”，`Flow` 回答“事情怎么走”。

## 3. Capability（图 1）

```ts
interface Capability {
  itemTypes: ItemType[];
  rules: HandoffRule[];
  skills: SkillRef[];
  connectors: ConnectorRef[];
  pages: PageSpec[];
}

interface ItemType {
  id: string;                // lead
  name: string;              // 线索
  fields: FieldDef[];        // 客户、联系人、来源、预算、需求、成单概率
  sources: string[];         // connector id：mail / web_form / wechat
  dedupeKeys: string[];      // source + message_id
  entryStageId: string;      // new
}

interface FieldDef {
  key: string;
  label: string;
  type: 'text' | 'number' | 'currency' | 'date' | 'enum' | 'ref';
  required?: boolean;
  options?: string[];
  filledBy: 'agent' | 'human' | 'connector';
}

interface HandoffRule {
  id: string;
  label: string;             // 报价 ≥ 30 万
  when: {
    kind: 'amount_gte' | 'first_external_reply' | 'abandon' | 'stage' | 'confidence_lt';
    field?: string;
    value?: number;
    stageId?: string;
  };
  action: 'approve' | 'decide' | 'provide_info';
  approver: 'owner' | 'manager' | 'role';
  why: string;               // 为什么必须人来定
  ask: string;               // 抽屉里那句“确认并发送”
}
```

`skills` 与 `connectors` **只能引用组织已有的资源**（技能库、连接器注册表），不能在蓝图里凭空声明一个不存在的系统。这保证“接入的系统来自连接器”。

## 4. Flow（图 2 + 图 3）

```ts
interface Flow {
  stages: Stage[];           // 我方步骤 = 看板列
  chains: DecisionChain[];   // 对方步骤 = 决策链
}

interface Stage {
  id: string;                // new / following / quoted / negotiating / renewal
  name: string;              // 新线索
  order: number;
  board: 'pipeline' | 'renewal';   // 看板只画 pipeline；老客户走 renewal
  agent: {                   // 助手办
    actions: string[];       // 识别去重、查 CRM、估概率、起草回复
    doneWhen: string;        // 内部状态：agent_done
  };
  human?: {                  // 交给人
    gate: string;            // 规则 id
    actions?: string[];      // 确认发送、改时间
  };
  skills?: string[];         // 这个助手步骤绑定的技能 id（技能在 capability.skills 里）
  counterparty?: {           // 卡在对方哪一步（图 3）
    chainId: string;
    nodeId: string;
    need: 'contacted' | 'approved';
  };
  exitTo?: string;           // 下一阶段
}

interface DecisionChain {
  id: string;
  name: string;              // 客户的决策链
  nodes: DecisionNode[];
}

interface DecisionNode {
  id: string;
  kind: 'person' | 'role' | 'step';  // 广义：人、角色、或对方的环节
  actor: string;             // 刘工 / 采购部 / 合同盖章
  role: string;              // 设备部 · 使用方 / 管预算 / 对方商务环节
  influence: 'user' | 'budget' | 'decision' | 'blocker';
  requiredFor?: string[];    // 哪些阶段必须先过这个人
  nextAction?: string;       // 请刘工引荐采购部
}
```

### 我方 / 对方怎么统一到同一张图

- `Stage` 是**我方**当前负责的动作，落在看板列。
- `DecisionNode` 是**对方**的角色，落在抽屉的决策链。
- 当 `Stage.counterparty.need` 未满足时，这个事项的接力棒在对方手里（“轮到对方”）；满足后回到我方。
- `Stage.human` 是**自己确认**：完成这次工作的工作台用户拍板，属于内部节点；决策链 UI 会把它显示成「我（工作台用户）」。
- `Stage.counterparty` 是**他人确认**：外部的人/角色/环节，属于决策链。确认方式可以是本系统用户代为确认、外部确认页，或 `POST /api/external/confirm/:token` Webhook。
- 图 3 的“还没接触”就是节点状态；它不是静态文案，而是每个事项自己的 `ChainState`。
- 节点是**广义**的：`kind='person'` 是具体的人，`kind='role'` 是部门/角色（如采购部），`kind='step'` 是对方的流程环节（如合同盖章）。三者都能成为卡点，区别只在 UI 上怎么称呼和由谁推进。

### 内部还是外部：搭建时的判别

- **内部**：本工作台成员、本组织成员、能被工作台直接指派或登录看到的人。写进 `Stage`；需要他拍板时用 `Stage.human.gate` 引用规则；下发人用 `assignees`。
- **外部**：客户、供应商、合作方、外部团队、外部审批人，以及用户点名但不在成员名单里的人。写进 `DecisionChain`；对应阶段用 `Stage.counterparty` 指向节点，`need='approved'` 表示审批/验收，`need='contacted'` 表示只需接触或回复。
- **一个阶段最多一个卡点**：内部确认写 `human`，外部等待写 `counterparty`。如果先内部确认再等外部审批，拆成两个阶段，不要在同一阶段同时挂两者。
- 阶段名用我方的动作（提交、等待、跟踪、催办、发布），不要用外部人的名字命名阶段。用户点名的每个外部审批/测试/验收动作，都应在某个阶段的 `counterparty` 里被引用，不能只放一个孤立节点。

## 5. 运行态

```ts
interface WorkItem {
  id: string;
  blueprintId: string;
  blueprintVersion: number;
  itemTypeId: string;
  stageId: string;
  fields: Record<string, unknown>;
  chains: ChainState[];      // 每个事项一份决策链状态
  pending?: {
    agent?: string;          // 助手正在办的事
    humanRuleId?: string;    // 需要人拍板
    waitingReply?: boolean;  // 等对方回消息
  };
  evidence: Evidence[];
  approvals: Approval[];
  timeline: TimelineEntry[];
  version: number;
}

interface ChainState {
  chainId: string;
  nodes: Record<string, 'unknown' | 'identified' | 'contacted' | 'engaged' | 'approved' | 'blocked'>;
  nextNodeId?: string;
}
```

## 6. 接力棒怎么算（唯一入口）

```ts
deriveBaton(item, blueprint):
  1. pending.agent            → 助手在办
  2. pending.humanRuleId      → 轮到我（规则给出 ask）
  3. stage.counterparty 未满足 → 轮到对方（指向链上的节点）
  4. pending.waitingReply     → 等对方回复
  5. 其余                      → 助手在办（兜底，不让事项悬空）
```

顺序是产品决策：助手能自己办完的事不打扰人；只有规则要求时才停下；对方没到位时明确告诉人卡在谁身上，而不是干等。

工作台的三个计数、看板卡片徽标、抽屉里的“要授权”全部由这个函数派生，**不再各写一份判断**。

## 7. 对话怎么生成这份结构

```
1. 读组织现状：技能库、连接器、已有蓝图、样例数据字段
2. 出 Capability（图 1）：事项类型、字段、规则、技能、连接、页面母版
3. 出 Flow.stages（图 2）：我方阶段、每阶段助手动作、人拍板点、出口
4. 查缺口，出 Flow.chains（图 3）：对方角色、影响、卡点、引荐路径
5. 用母版生成 pages，并给每页声明数据绑定
6. 预览 + 对话修改（只改结构，不改运行态）
7. 校验 → 人确认 → 发布新版本 → 岗位成员的工作台按新版本重建视图
```

对话修改只作用于**草稿**：改阶段名、加规则、调整决策链、换页面母版。已发布版本不可变，运行中的事项保留原版本，新事项用新版本。

## 8. 校验（发布前必须全过）

- 每个 `Stage.exitTo` 指向存在的阶段，且没有环。
- `human.gate`、`counterparty.chainId/nodeId`、`pages[].stageIds`、`stage.skills` 都能解析。
- `flow.confirmations` 每个确认点都绑定 `stageId`；自己确认带 `ruleId`，他人确认带 `chainId/nodeId`。系统连接只为这些点生成 Webhook。
- 每个 `ItemType` 有入口阶段；每个阶段至少被一个事项类型使用。
- `skills` 与 `connectors` 存在于组织注册表；未接通的连接标记 `pending`，不阻塞发布但要在预览里显示。
- 页面引用的字段都在 `ItemType.fields` 里；数据绑定 key 在白名单内。
- 至少一个“人来定”的节点：内部 `human.gate` 或外部 `counterparty` 都算。纯外部审批流程合法，不要为了过校验硬加内部人审。

## 9. 示例（华东销售）

```jsonc
{
  "flow": {
    "stages": [
      { "id": "new", "name": "新线索", "board": "pipeline",
        "agent": { "actions": ["识别去重", "查 CRM", "查产品手册", "估概率", "起草回复"] },
        "human": { "gate": "first-reply" }, "exitTo": "following" },
      { "id": "following", "name": "跟进中", "board": "pipeline",
        "agent": { "actions": ["起草跟进", "约会议", "纪要写回 CRM"] },
        "human": { "gate": "abandon" }, "exitTo": "quoted" },
      { "id": "quoted", "name": "待报价", "board": "pipeline",
        "agent": { "actions": ["按价格表出报价", "查毛利底线"] },
        "human": { "gate": "quote-30w" }, "exitTo": "negotiating" },
      { "id": "negotiating", "name": "谈判中", "board": "pipeline",
        "agent": { "actions": ["合同交接", "付款条件比对"] },
        "counterparty": { "chainId": "customer", "nodeId": "sign", "need": "approved" } },
      { "id": "renewal", "name": "老客户", "board": "renewal",
        "agent": { "actions": ["盯续约", "设备用量", "回访"] } }
    ],
    "chains": [{
      "id": "customer", "name": "客户的决策链",
      "nodes": [
        { "id": "liu", "actor": "刘工", "role": "设备部 · 使用方", "influence": "user" },
        { "id": "purchase", "actor": "采购部", "role": "管预算", "influence": "budget", "nextAction": "请刘工引荐采购部" },
        { "id": "zhou", "actor": "周总", "role": "厂长 · 拍板人", "influence": "decision" },
        { "id": "sign", "kind": "step", "actor": "合同盖章", "role": "对方商务环节", "influence": "blocker", "requiredFor": ["negotiating"] }
      ]
    }]
  }
}
```

## 10. 非目标

- 不做任意状态机 DSL；阶段是线性主线 + 可选的对方链，不用支持并行分支、回退到任意阶段（首期只允许“退回上一阶段”）。
- 不把运行态写进蓝图；蓝图只描述结构，事项状态独立存储。
- 不让对话直接改已发布版本；只能生成新草稿。
