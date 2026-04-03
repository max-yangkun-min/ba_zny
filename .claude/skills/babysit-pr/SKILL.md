---
name: babysit-pr
description: 轮询监控 Codex PR Review，自动修复并回复。当用户说"监控PR"、"babysit"、"等codex review"时触发。
allowed-tools: Bash, Edit, Read, Glob, Grep, Agent
---

# Babysit PR — 自动监控 Codex Review 并修复

## 参数

$ARGUMENTS — PR 编号（可选）。如果未提供，从当前对话上下文中推断。

## 任务

持续监控 GitHub PR 上的 Codex 自动 review，修复代码并回复 comment。如果确有问题但不需要修复的，提GitHub issue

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
- **0** → 有未回复的 Codex comment（脚本最后一行输出未回复 comment ID 的 JSON 数组），进入步骤 3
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

按步骤 3d 的方式处理，但注意评论来源不是 Codex bot。处理方式相同：读取代码、判断是否修复、回复评论。

#### 3d. 处理 Codex Comments（退出码 0）

根据脚本输出的 comment ID 列表，逐条获取 comment 详情并处理：

```bash
gh api repos/{owner}/{repo}/pulls/{pr_number}/comments/{comment_id}
```

对每条 comment：

1. **读取涉及的代码**：根据 comment 的 `path` 和 `line`/`original_line` 读取相关文件
2. **判断是否修复**：
   - 有信心修复且合理 → 修复代码
   - 不适用或当前代码更合理 → 不修复，且comment。如果确有问题但不需要当前PR修复的，提GitHub issue，以避免遗漏
   - **无法自信判断**（架构决策、业务逻辑不确定）→ **立即暂停，告诉用户哪条 comment 需要人工决策，等待用户指示**
3. **回复 comment**（无论是否修复）：

```bash
gh api repos/{owner}/{repo}/pulls/{pr_number}/comments/{comment_id}/replies \
  -f body='> **Codex 建议**：{用中文重新阐述 comment 核心内容}

{修复说明 / 不修复的理由}'
```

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

- **不要修改 components/ui 里的代码**（shadcn/ui 库）
- **不要修改提示词**，除非 Codex 明确指出提示词有 bug
- 每次修复后运行项目的 lint/type check（如有）
- Reply 使用中文，commit message 使用英文
- 如果 PR 的 repo 不在当前目录，使用 `--repo` 参数操作 `gh` 命令
