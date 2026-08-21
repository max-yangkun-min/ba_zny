# Prompt 与 User Context 组装重构

本目录记录 Blade Agent 提示词与用户上下文组装机制的重构方案。

- [需求文档](requirements.md)
- [技术设计](design.md)
- [实施计划](tasks.md)

## 一句话方案

用短而稳定的 System Sections 承载平台规则；把 AGENTS.md、Skill catalog 和 Runtime 状态作为有来源、可观察、可在压缩后恢复的 user-role Context，并用声明式 `order` 管理顺序。

## 两个动机

1. **扩展性**：新增一段提示词只需在自己的领域模块里注册一次，不用改中央参数表和拼装顺序。
2. **前缀缓存**：`_refresh_system_prompt()` 每次 LLM step 前整体重建 system prompt，而里面混着 cwd、workspace tree、运行环境、日期和 AGENTS.md 正文。任何一处变化都让 provider 前缀缓存从头失效。迁移后 system prompt 对同一 Solution/Mode/工具集合逐字稳定。

## 已确认的输入顺序

```text
100  CONTEXT agent-instructions
200  CONTEXT skill-catalog
300  CONTEXT runtime-context
∞    USER    当前用户要求
```

相同 Context 仍在模型可见历史中时不会重复发布。内容变化、删除或被 compaction 折叠后，框架在下一次 LLM 请求前追加完整 replacement。

每轮对话开始时，Context 和用户消息由 `agent_loop()` **之上**的一个原子操作按顺序落库。

这里不能靠 agent loop 内部的「请求前钩子」（`core/hooks.py` 的 `LlmRequestHook`，每次调模型前跑一次；自动压缩的 `CompressLlmRequestHook` 就挂在上面）。原因是 `ChatOrchestrator` 在进 loop 之前就已经把用户消息写进历史了，钩子再补 Context 只会得到 `USER → CONTEXT`，顺序正好反。

同一轮里工具跑完之后的**后续 step 仍然走这个钩子**：那时用户消息早已落库，Context 只需要追加在已闭合的 tool result 之后。

## Instruction 文件规则

Workspace 与 Codex CLI 对齐：从项目根目录到当前 cwd 逐级发现，每个目录最多选择一个文件。

```text
AGENTS.override.md
AGENTS.md
CLAUDE.md
```

不同目录和 Home、Solution、Role 选出的文件全部按顺序合并，不做隐式覆盖。软链接可以使用，但最终目标必须位于对应的 Session Home、Session Solution 快照或 Workspace 授权根内。合并后有整体字节上限——这部分内容每次压缩后都会恢复，没有上限就可能拼出压缩救不回来的常驻开销。

## 投影的三个动作

每次调模型前，框架拿「现在应该是什么」和「模型可见历史里已经有什么」比对，对每个 Context 得出一个动作：

| 动作 | 做什么 | 什么时候 |
|---|---|---|
| `published` | 追加一条**完整快照**给模型 | 这个 key 从没发过、内容变了、或旧值被压缩折叠掉了要恢复 |
| `retained` | **什么都不做**，不写任何条目 | 同 key 同内容的快照还在可见历史里；或这次读不到文件，保留上次的值 |
| `removed` | 追加一条**墓碑**，告诉模型这份内容不再适用 | 可见历史里有非空快照，而现在确实空了（比如 AGENTS.md 被删了） |

`retained` 覆盖了两种意思不同但行为相同的情况：内容没变，以及**读不到内容**。后者很关键——权限不足、IO 出错、模板渲染失败时必须保留上次的值，绝不能发 `removed`。「读不到」和「被删除」对模型是完全相反的指令。

## 三个刻意的简化

- **`published` 合并了三种情形**（首次发布、内容变更、压缩后恢复）。它们的产出完全相同，都是写一条完整快照；拆开会逼投影层回答"这个 key 历史上到底发过没有"，而被压缩折叠掉的条目和从没发过的条目在可见历史里长得一模一样，要区分就得额外扫原始 JSONL 和分支祖先链。合并后只需一次可见历史查询，区分信息留在 trace 的 `reason` 字段供排查。
- **revision 基于渲染后的模型可见内容**，不接受 contributor 自报的语义身份。语义身份能省下少量重发，但代价是"内容变了却判定为 retained"这种静默失效。
- **子智能体不做投影。** 子 loop 的历史由 `build_child_llm_context()` 单独重建、且不会被 compaction 折叠，投影在这里没有可解决的问题。共用 Registry 渲染，结果一次性拼进初始 user prompt。

## 可观察性

Assembly trace（Section/Context 的来源、order、状态、revision）和 Provider repair 映射都写进现有的 payload capture 通道，不新建第二套 Provider 输入调试栈。

## 兼容边界

旧 Session 不迁移、不改写历史，升级后的下一次 live 请求注入当前完整 baseline。这个结论要用冻结的迁移前会话 fixture 实测，不能只靠"append-only 所以安全"推断。

旧 SDK（1.0.x）的 `MessageList` 用正向 kind 判断，会把 Context 渲染成普通用户气泡。仓库禁止新增版本协商，因此这是明确接受的降级。

**Replay（按历史回放）不受影响，这个 PR 不改变回放功能。**

回放的做法是把源会话的条目复制进一个新会话、向前端重放事件，期间**不调用模型**。所以 Context 复不复制都不影响回放出来的内容，我们选择不复制。等用户接管、转成自主对话后的第一次真实请求，Projector 会按**当前**的文件状态发一份新的 baseline——新会话本来就该用自己现在的文件，而不是被复制来的旧快照。
