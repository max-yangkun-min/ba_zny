---
name: Git 版本管理指南
description: >-
  在沙盒容器内使用 Git 管理项目代码：克隆、提交、推送、拉取、提交 PR 与合并
---

## 何时使用

当用户需要从 Git 仓库克隆项目、提交代码、推送到远程或拉取更新时，阅读本指南。

## 执行流程

```mermaid
flowchart TD
  A[用户提出 Git 操作需求] --> B[配置 Git 认证]
  B --> C{用户给的仓库地址}
  C -- 完整 URL --> D[直接使用]
  C -- 只有仓库路径 --> E[用 GIT_HOST 拼接]
  D --> F[克隆仓库]
  E --> F
  F --> G[创建功能分支开发]
  G --> H[开发完成，用户满意]
  H --> I[询问用户是否提交 PR]
  I -- 是 --> J[commit + rebase + push 分支]
  J --> K[告知用户 PR 已创建]
  K --> L{用户说合并}
  L --> M[执行 merge + push]
  I -- 否 --> N[结束]
  M --> N
```

## 第一步：配置 Git 认证

**在执行任何 Git 远程操作之前**，先配置全局认证头：

```bash
git config --global http.extraHeader "Authorization: Basic $(echo -n "git:${GITEA_TOKEN}" | base64)"
```

配置后所有 `clone`、`push`、`pull`、`fetch` 自动携带认证，后续命令无需在 URL 中嵌入密码。

> **禁止**使用 SSH 协议，沙盒内没有 SSH 密钥。

## 远程 URL

根据用户提供的仓库地址，分两种情况：

### 情况 A：用户给了完整 URL

如 `http://git.example.com:3000/org/repo.git`，直接使用：

```bash
git clone http://git.example.com:3000/org/repo.git
```

### 情况 B：用户只给了仓库路径

如 `system/test`、`org/repo`，用环境变量 `GITEA_URL` 拼接：

```bash
git clone "${GITEA_URL}/system/test.git"
```

沙盒环境变量：
- `GITEA_URL` — 默认 Git 服务器完整地址（如 `http://host.docker.internal:3000`）
- `GITEA_TOKEN` — 访问密码（已通过 extraHeader 全局配置，无需手动拼接）

## 常用操作

### 克隆仓库

```bash
git clone "<仓库 URL>"
cd <repo>
```

### 初始化新仓库并推送

```bash
cd "$PROJECT_NAME"
git init
git add .
git commit -m "init: 初始化项目"
git remote add origin "<仓库 URL>"
git push -u origin main
```

### 日常提交与推送

```bash
git add .
git commit -m "feat: 添加用户列表页面"
git push origin main
```

### 分支操作

```bash
git checkout -b feat/new-feature
# ... 开发 ...
git add .
git commit -m "feat: 新功能"
git push origin feat/new-feature
```

## 开发完成：提交 PR 与合并

这是 Git 项目开发工作结束的标准流程。

### 时机

当功能开发完成、用户对效果大致满意时，**主动询问用户是否要提交 PR**。例如：
> 「功能已经开发完成，要我提交一个 PR 吗？」

不要等用户主动提，也不要未经询问就直接提交。

### 提交 PR

```bash
# 1. 确保在功能分支上
git checkout -b feat/expense-approval

# 2. 提交所有变更
git add .
git commit -m "feat: 添加报销审批功能"

# 3. 推送前先 rebase 主分支，确保基于最新代码
git fetch origin main
git rebase origin/main

# 4. 推送分支到远程
git push origin feat/expense-approval
```

推送后告知用户 PR 已创建，附上 PR 地址。

### 合并

**只有用户明确说「合并」「merge」时才执行**，不要自作主张：

```bash
# 切回主分支并拉取最新
git checkout main
git pull origin main

# 合并功能分支
git merge feat/expense-approval

# 推送主分支
git push origin main

# 清理功能分支（可选）
git branch -d feat/expense-approval
```

## 注意事项

- 提交前先 `git status` 和 `git diff` 确认变更内容
- 提交信息使用中文，前缀保持英文（如 `feat:`, `fix:`, `docs:`）
- 不要提交 `node_modules/`、`__pycache__/`、`.env` 等文件，确保 `.gitignore` 配置正确
