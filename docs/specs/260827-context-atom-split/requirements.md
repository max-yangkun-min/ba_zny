# 需求文档

## 简介

`docs/specs/260817-prompt-context-assembly/` 把模型输入拆成了 System Section 与 User Context 两层，并用 `ContextProjector` 实现了 append-only 的发布语义。落地之后暴露出一个新问题：**Context 的粒度太粗**。

当前只有 5 个 User Context，其中 3 个是混合块：

- `workspace-context / session-workspace` 一个 revision 同时绑住工作目录、目录树、环境变量名和日期；
- `runtime-context / session-runtime` 同时绑住网络直连能力、WebSearch/WebFetch 可见性和平台周边服务；
- `agent-instructions / baseline` 把平台烘焙的沙盒说明和用户自己的 AGENTS.md 合并成一块。

粒度粗带来三个后果。第一，任何一个细节变动都让整块重新发布，历史里堆满几乎相同的快照。prodapp 上一个真实会话（`/opt/box-deploy/workspace/2026-0827-0157-20vramww/.blade/history/session.jsonl`，589 行）里 38 条 Context 条目中，`workspace-context` 自己就占了 1 次 initial + 28 次 changed。第二，混合块掩盖了两个真实缺陷（见需求 2、需求 3），因为它们的症状都表现为"这一块又变了"。第三，变化速度差异极大的内容被绑在同一个位置上，前缀缓存无法稳定。

本次改动把 5 个混合 Context 拆成 13 个原子来源，每个原子独立判断 revision，并顺带修掉拆分过程中暴露出来的两个缺陷。**不改 `ContextProjector` 的状态机，不引入新的编排层，不改变 append-only 语义。**

## 术语

- **原子来源**：一个 `registry.context()` 注册项，拥有唯一且稳定的 `ContextSource(kind, form, key)`。
- **source identity**：`(source.kind, source.key)` 二元组，`ContextProjector` 用它在可见历史里找同一来源的最新条目。
- **revision**：`sha256(kind/form/key/version + 渲染后正文)`，决定本次是 `published` 还是 `retained`。
- **输入**：会触发一次 `open_step()` 的事件。当前只有三类：真实用户消息、空闲会话上的后台任务完成通知、空闲会话上的看板智能体通知。

## 需求

### 需求 1 - Context 拆成按变化速度分组的原子来源

**用户故事：** 作为维护提示词装配的开发者，我想要每一类上下文各自独立判断是否变化，以便一个细节的变动不会让无关内容整块重发。

#### 验收标准

1. 当 `PromptRegistry` freeze 之后，注册表中的 User Context 应该是 13 个，每个拥有互不相同的 `(kind, key)`。
2. 当一次装配中只有工作目录发生变化时，`ContextProjector` 应该只对工作目录原子返回 `published`；其余原子中此前已 `Present` 的应该返回 `retained`，此前就是 `Absent` 的应该保持 `Absent` 且不产生条目。
3. 当一次装配中只有日期跨天时，系统应该只追加 `date-info / today` 一条 Context 条目。
4. 当同一原子两次装配的渲染正文逐字相同时，系统应该不追加任何历史条目。
5. 当某个原子的渲染抛出异常时，该原子应该返回 `Unavailable`；共享同一条读取管线的原子允许一起失败，不共享管线的原子必须不受影响。
6. 当原子来源被拆分后，任一原子的 `key` 都不应该包含日期、会话 ID、生成计数或内容摘要等随内容变化的值。
7. 当某一份说明文件读取失败或模板渲染失败时，只有该文件所属 scope 对应的原子应该返回 `Unavailable`，同一管线中其余 scope 的原子应该正常投影。

### 需求 2 - 修复工作区目录树的往返重发

**用户故事：** 作为使用智能体的业务用户，我想要智能体看到的工作区目录结构是当前的，以便它不会按几十轮之前的目录状态做判断。

#### 验收标准

1. 当一次输入到达时，系统应该重新生成工作区目录树。
2. 当新生成的目录树与可见历史中最新的目录树逐字相同时，系统应该返回 `retained` 而不追加条目。
3. 当工作区新增或删除了深度 2 以内的可见条目时，系统应该在下一次输入时追加一条新的目录树快照。
4. 当同一个会话连续经历多次输入且工作区未变化时，系统应该只在首次输入时追加一条目录树条目。
5. 当工作区从会话开始到当前一直为空时，目录树原子应该返回 `Absent`，且不产生任何条目。
6. 当工作区此前非空、之后被清空时，系统应该按投影器的通用规则追加一条 `removed` 标记——工作区真的空了，这个信号应该让模型知道。

> 现状：`orchestrator/chat.py` 的 `_maybe_build_workspace_tree()` 用进程内集合 `_workspace_tree_injected_sessions` 保证"一个会话只注入一次"，之后返回 `None`。在混合块里这表现为整块 revision 在"有树/无树"之间往返，`cleanup_session()` 清空集合后又翻回来。拆分之后若不修，目录树原子会在 `Present` 与 `Absent` 之间往返并产出 `removed` 条目，问题会更严重。

### 需求 3 - 平台沙盒说明独立注入，且不覆盖用户的全局说明

**用户故事：** 作为在沙盒里工作的用户，我想要自己写在 `/root/.agents/AGENTS.md` 的全局约定一直有效，同时仍然能看到平台对这台沙盒的能力说明。

#### 验收标准

1. 当沙盒容器完成 HOME 初始化时，系统应该把烘焙的沙盒说明写入 `/root/.blade/SANDBOX_DESC.md`。
2. 当沙盒容器完成 HOME 初始化时，系统不应该写入或覆盖 `/root/.agents/AGENTS.md`。
3. 如果 `/root/.agents/AGENTS.md` 存在且与烘焙的沙盒说明逐字节相同，那么系统应该删除它。
4. 如果 `/root/.agents/AGENTS.md` 存在但与烘焙的沙盒说明不同，那么系统应该原样保留它。
5. 当沙盒说明可读时，系统应该把它作为独立的 `sandbox-description` 原子注入，正文中包含它的可见路径以及"由平台维护、请勿修改"的说明。
6. 当用户同时拥有 `/root/.agents/AGENTS.md` 时，沙盒说明与用户全局说明应该作为两个独立 Context 条目同时出现，互不覆盖。

> 现状：`host/sandbox/_docker_agent_home.py` 无条件 `cp /opt/blade/sandbox-meta/AGENTS.md /root/.agents/AGENTS.md`，用户改动每次建容器都被覆盖。同时 `instructions/prompt_contribution.py` 的 `selected_fallbacks` 过滤按 scope 去重，`sandbox_agents_instruction()` 挂的 `scope="home"` 与被发现的 `/root/.agents/AGENTS.md` 撞车，导致那份 inline 沙盒说明**永远被丢弃**。也就是说今天沙盒说明能进提示词，完全依赖"平台偷偷覆盖了用户文件"这条路径。

### 需求 4 - 按变化速度排列注入顺序

**用户故事：** 作为关注推理成本的开发者，我想要几乎不变的上下文永远待在历史前部，以便 provider 的前缀缓存能稳定命中。

#### 验收标准

1. 当注册表 freeze 之后，慢变化组所有原子的 `order` 都应该小于中变化组的任一 `order`，中变化组的都应该小于快变化组的任一 `order`。
2. 当一次输入产生多个 `published` 原子时，追加进历史的顺序应该与 `order` 升序一致。
3. 当子智能体拼接初始 user prompt 时，各 Context 段落顺序应该与 `order` 升序一致。

> 说明：历史是 append-only，首轮之后每次新增都落在历史末尾，与 `order` 无关。`order` 真正决定的是首轮排列，以及"慢变化块此后一直待在历史前部不再重发"这个稳定前缀。

### 需求 5 - 三个展示面把连续的 Context 折叠成一行

**用户故事：** 作为查看调试日志或 Lite 视图的用户，我想要一批上下文注入折叠成一行，以便会话首轮不会被十几行注入记录淹没。

#### 验收标准

1. 当渲染中出现连续的 Context 条目时，展示面应该把它们合并为一行摘要，摘要中包含这一组的条目数量。
2. 当用户展开该行时，展示面应该逐条列出组内的每个 Context，每条保持它在该展示面上原有的展示内容（调试日志展示正文，Lite 视图展示摘要，本次不改变各自的内容契约）。
3. 当流式过程中同一组的条目陆续到达时，已展开的组不应该因为组内条目增加而收起。
4. 当同一会话分别以流式和 REST 历史加载渲染时，分组结果应该完全一致。
5. 当分组判定逻辑实现后，`apps/web` 与 `packages/agent-react` 应该共用同一份判定实现，不各写一份。

### 需求 6 - 保持既有语义不变

**用户故事：** 作为依赖会话历史的维护者，我想要这次改动只改变粒度，不改变发布语义，以便历史与压缩恢复行为保持可预测。

#### 验收标准

1. 当任一原子的内容发生变化时，系统应该在历史末尾追加新版本，且不修改或删除任何已有条目。
2. 当强制压缩把某个原子的可见条目压掉时，`ForcedCompactionContextRehydrator` 应该只对被压掉的那些原子追加 `rehydrated`，其余返回 `retained`。
3. 当输入是工具往返、后台心跳或纯 UI 事件时，系统不应该触发任何 Context 检查或追加。
4. 当会话正在运行、通知走 `append_pending_user_message()` 进入 core loop 时，系统不应该重新投影 Context。
5. 当同一 `(kind, key)` 出现多个历史版本时，模型可见历史应该保留全部版本，最新版本在最后。
