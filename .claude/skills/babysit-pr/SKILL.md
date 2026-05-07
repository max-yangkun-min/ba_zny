---
name: babysit-pr
description: 轮询监控 Codex PR Review，自动修复并回复。当用户说"监控PR"、"babysit"、"等codex review"时触发。
allowed-tools: Bash, Edit, Read, Glob, Grep, Agent
---

# Babysit PR — 自动监控 Codex Review 并修复

## 参数

$ARGUMENTS — PR 编号（可选）。如果未提供，从当前对话上下文中推断。

## 任务

持续监控 GitHub PR 上的 Codex 自动 review。对每条 comment 先做"修不修"的决策，再执行修复或解释不修的理由。每条处理完都要同时**回复 comment 并 resolve 对应的 review thread**。

## 核心原则：决策是否修 > 真的去修

这是整个流程**最重要的一条规则**，优先级高于任何具体的修复动作。

修得越多，代码距离最初设计的偏离就越多，冗余和隐患越大。很多 Codex 建议是基于不适用的假设或罕见到可忽略的路径，默认**不修**。

对每条 comment，先自问：

- 这是**真实存在**的问题吗？还是基于不适用的假设？
  - 例："8k context window 下会如何"——如果项目根本不用 8k 模型，不修
  - 例："如果用户连续调 100 次且每次 content 相同"——如果是罕见极端场景，不修
- 我们代码的**原始设计**是否本来就考虑了这一点？
  - 如果原设计已经权衡过，不要为了 review 意见背离原设计
- 修了会不会**引入新复杂度**？新增参数、新增分支、新增抽象？
  - 一个参数一个分支本身就是债。只在真实收益大于成本时加
- 修了会不会**掩盖**更深层的问题？
  - 在表面抹平症状而不是修根因，往往让 bug 更难被后续发现

**默认倾向是"不修"**。只在以下情况修：

1. 真实的功能性 bug（会导致用户可感知的错误行为）
2. 会影响数据一致性、安全性、或其它可测的硬性指标
3. 简单明确的代码质量改进（删除死代码、修正命名、修 type error），不增加分支逻辑

不修不是偷懒——把每个 comment 当成一次"设计回顾"，能抵挡住的 review 意见越多，代码越稳。

## 执行流程

### 1. 确定 PR

- 如果 `$ARGUMENTS` 提供了 PR 编号，使用它；否则从对话上下文推断
- 确定 `owner/repo`：优先从对话上下文获取，否则用 `gh repo view --json nameWithOwner -q .nameWithOwner` 获取当前 repo
- 运行 `gh pr view <number> --repo <owner/repo> --json number,title,headRefName` 确认 PR 存在
- 运行 `gh pr diff <number> --repo <owner/repo>` 了解 PR 整体改动

### 2. 等待 Codex Review 或检测未回复 comment

运行本 skill 自带的阻塞脚本：

```bash
bash wait-codex-review.sh {owner/repo} {pr_number}
```

> 注意：`wait-codex-review.sh` 与本 SKILL.md 同目录，Claude Code 会在 skill 目录下解析相对路径。

脚本会自动检测 CI 状态、合并冲突、👀 reaction、未回复评论等。根据退出码：
- **0** → 有未回复的 Codex comment（脚本最后一行输出未回复 comment ID 的 JSON 数组），进入步骤 3d
- **1** → 审核通过（无未回复 comment），通知用户，结束
- **2** → 超时，通知用户，结束
- **3** → CI check 失败（stdout: 失败的 check 名称 JSON 数组），进入步骤 3a
- **4** → 合并冲突，进入步骤 3b
- **5** → 其他 reviewer 的未回复评论（stdout: comment ID 的 JSON 数组），进入步骤 3c

### 3. 处理异常情况

根据退出码进入对应的处理分支：

#### 3a. CI 失败（退出码 3）

1. 解析脚本输出的失败 check 名称列表
2. 用 `gh pr checks {pr_number} --repo {owner/repo} --json name,state,detailsUrl --jq '.[] | select(.state == "FAILURE" or .state == "ERROR")'` 获取失败 check 的详情 URL
3. 用 `gh run view {run_id} --repo {owner/repo} --log-failed` 获取失败日志（run_id 从 detailsUrl 中提取），或直接访问 detailsUrl 查看失败详情
4. 分析失败原因，修复代码
5. 提交推送后回到步骤 2

#### 3b. 合并冲突（退出码 4）

1. 用 `gh pr view {pr_number} --repo {owner/repo} --json baseRefName --jq .baseRefName` 获取 base 分支
2. 运行 `git fetch origin` 和 `git merge origin/{base_branch}`
3. 如果有冲突文件，读取并解决冲突
4. 提交推送后回到步骤 2

#### 3c. 其他 reviewer 的未回复评论（退出码 5）

按步骤 3d 的方式处理，但注意评论来源不是 Codex bot。处理方式相同：读取代码、做决策、回复 + resolve。

#### 3d. 处理 Codex Comments（退出码 0）

根据脚本输出的 comment ID 列表，**逐条**获取详情并处理：

```bash
gh api repos/{owner}/{repo}/pulls/{pr_number}/comments/{comment_id}
```

对每条 comment 执行三个步骤：

##### 步骤 1：读取涉及的代码

根据 comment 的 `path` 和 `line`/`original_line` 读取相关文件，搞清楚 comment 指向的具体代码上下文。

##### 步骤 2：做"修不修"决策

参考本文档顶部的"核心原则"。把决策过程显式化：

- 先判断这是否"真实存在的问题"（而不是假设场景）
- 再判断"修了是否引入额外复杂度 / 偏离原设计"
- 得出结论：**修** / **不修** / **需要用户决策**

三种结果对应的处理：

- **修** → 进入步骤 3
- **不修** → 跳过代码改动，直接到步骤 3 回复 + resolve。如果问题确有价值但不该在当前 PR 修，**提 GitHub issue** 跟踪
- **需要用户决策**（架构级变更、业务不确定）→ **立即暂停**，告诉用户哪条 comment 需要人工判断，等待用户指示

##### 步骤 3：回复 comment + resolve review thread

**无论修还是不修，都要同时完成两个动作**：

- **回复 comment**：必须使用中文，并且先用 Markdown 引用块 `>` 复述原 comment 的问题，再给出回答。
  - 引用不是一句标题，也不是机械翻译 comment 标题；必须解释到"为什么这是问题 / 影响是什么 / 它绕过了什么设计约束"这一层。
  - 引用应保留原 comment 的关键因果链，让不看英文原文、也不熟悉当前项目的人能独立理解问题。
  - 引用必须补齐必要上下文：涉及哪个功能路径、当前代码实际做了什么、在什么触发条件下会出错、用户或系统会看到什么错误结果。
  - 引用应使用业务和系统行为语言，避免只写代码符号堆砌。可以保留关键函数名、事件名、字段名，但要解释这些名字在当前问题中的作用。
  - 如果 comment 涉及前后端状态、数据库、事件流或历史回放一致性，引用中必须说清楚"哪一端已经变化、哪一端没有收到同步、刷新前后为什么表现不同"。
  - 如果 comment 涉及安全或权限，引用中必须说清楚"原本的边界是什么、现在通过什么路径绕过、绕过后能拿到或修改什么"。
  - 如果 comment 涉及边界条件，引用中必须说清楚这个边界条件是否可能由真实用户路径触发，而不只写"某某情况下会失败"。
  - 引用后再说明决策：修 / 不修 / 提 issue / 需要用户决策，并说明理由。
  - 如果已修，说明修复点和验证；如果不修，说明为什么这个假设不适用或为什么不应在当前 PR 修。
- **Resolve 对应的 review thread**：标记此 thread 已处理

推荐回复格式：

```markdown
> 问题：在 Solution 会话里，直接 skill 工具如果找不到 session 内已加载的 skill，还会回退到全局 SkillRegistry。这样模型只要知道某个全局 skill_id，即使该 skill 没在当前 solution 的 private/imported skills 里，也能读取或执行它，绕过 Solution allowlist。

已处理：这是 solution 隔离的真实问题。现在 solution session 的直接 skill 工具只查当前 session skill snapshot；找不到就返回错误，不再回退全局 registry。验证：...
```

更好的引用示例：

```markdown
> 问题：在回放模式里，如果源会话已经没有下一条可回放的用户消息，后端会先把当前用户输入写进历史并把 demo_state 标成 completed，然后 socket handler 直接返回，不再进入普通 `engine.chat()`。这会让用户刚输入的问题没有任何 AI 回复；前端收到的状态却像一轮对话已经结束，用户很难判断是回放结束还是系统吞掉了消息。

已处理：这是素材耗尽路径下的真实功能问题。现在素材耗尽时只退出回放态并继续走普通对话，用户输入会由真实模型处理。验证：...
```

较差的引用示例（不要这样写）：

```markdown
> 问题：空 demo turn 没处理。

已处理。
```

只有 resolve 成功后，该 comment 才算"处理完毕"——否则 `wait-codex-review.sh` 会不停把它当作未回复项挑出来，babysit 陷入死循环。

### 4. 提交推送

如果有代码修改：

1. 先确认当前分支与 PR 的 `headRefName` 一致，如不一致则切换到正确分支
2. 执行提交推送：

```bash
git add {modified files}
git commit -m "fix: address codex review comments on PR #{pr_number}"
git push
```

commit message 用英文，简洁说明修复内容。

### 5. 循环

回到步骤 2，继续等待下一轮 Codex review。

## 重要规则

- **决策优先于修复**。默认倾向"不修"，能挡住的 review 意见越多，代码越稳
- **必须 resolve thread**。只回复不 resolve 会让 comment 无限重现，babysit 死循环
- **回复必须先引用问题**：每条 review reply 第一段必须是 `>` 引用块，且引用内容要用中文解释完整问题，不要只写一句很短的问题标题
- **不要修改 components/ui 里的代码**（shadcn/ui 库）
- **不要修改提示词**，除非 Codex 明确指出提示词有 bug
- 每次修复后运行项目的 lint/type check（如有）
- Reply 使用中文，commit message 使用英文
- 如果 PR 的 repo 不在当前目录，使用 `--repo` 参数操作 `gh` 命令
