# 分支与版本策略

## 核心思路

**只有在 GitHub 上点 Release，镜像才会推到阿里云（ACR）。**

- 开发者手动打 `dev-YYYYMMDD-<sha>` tag → CI 构建 → **ghcr.io**
- 研发拉 ghcr.io 镜像测试，确认没问题
- 在 GitHub 上对同一个 commit 点 **Create Release**，填 `v1.X.Y` → CI 构建镜像并发布同版本 SDK → **ghcr.io + ACR + NPM**

只有一个分支（main），没有 release 分支。等以后需要在旧版本上 hotfix 时，再从 v tag 拉分支。

## 两种 Tag

| Tag 格式 | 谁创建 | CI 推到哪 | 用途 | 示例 |
|---|---|---|---|---|
| `dev-YYYYMMDD-<sha>` | 开发者手动打 | ghcr.io | 内部测试 | `dev-20260626-abc1234` |
| `v1.X.Y` | 只能通过 GitHub Release 自动创建 | ghcr.io + ACR + NPM | 交付客户 | `v1.1.1` |

## 全景图

```
main ──→ PR merge ──→ PR merge ──→ PR merge ──→ PR merge ──→ ...
               │                            │
          觉得值得测一下                觉得值得测一下
               │                            │
          手动打 tag                    手动打 tag
      dev-20260610-abc1234          dev-20260626-def5678
          CI → ghcr                    CI → ghcr
               │                            │
          研发拉镜像测试               研发拉镜像测试
          测试通过 ✅                   测试通过 ✅
               │                            │
     GitHub Release v1.1.1        GitHub Release v1.2.0
       (同一个 commit)                (同一个 commit)
          CI → ghcr + ACR            CI → ghcr + ACR
               │                            │
          交付客户 A                   交付客户 B
```

## CI 触发规则

| 事件 | 镜像 Tag | 推到哪 | 说明 |
|---|---|---|---|
| tag push `dev-*` | `dev-20260626-abc1234` | ghcr.io | 开发者手动打 tag 触发 |
| GitHub Release | `v1.1.1` | ghcr.io + ACR + NPM | 在 GitHub 上点 Release 触发 |

### v* tag 防误推

约定 `v*` tag 只能通过 GitHub Release 创建，不允许手动 `git push`。CI 增加一个检查：检测到 `v*` tag push 但没有对应的 GitHub Release 时，发通知提醒删除。即使误推，也不会到 ACR——ACR 只由 Release 事件触发。

## 发布完整流程

### 1. 打 dev tag 测试

开发者认为某个 commit 值得测试，手动打 dev tag：

```bash
git tag dev-$(date +%Y%m%d)-$(git rev-parse --short HEAD)
git push origin dev-$(date +%Y%m%d)-$(git rev-parse --short HEAD)
# CI 自动构建 → ghcr.io
```

### 2. 拉镜像验证

```bash
docker pull ghcr.io/blade-hq/blade-agent:dev-20260626-abc1234
# 部署到测试环境 → 跑完整测试
```

### 3. 测试通过 → GitHub Release

在 GitHub Releases 页面，选同一个 commit，填 tag `v1.1.1` 或更高版本，点 Publish。CI 检测到 Release 事件 → 用该 tag 同时构建镜像并发布同版本 SDK → 推 ghcr.io + ACR + NPM。

### 4. 记录发货信息

客户名 → v1.1.1 → 发货日期（飞书多维表格或 deployments.json）

## 版本号升级规则

| 位 | 何时升 | 示例 |
|---|---|---|
| **PATCH** (`v1.1.Y`) | bug 修复、小改动 | `v1.1.2` |
| **MINOR** (`v1.X.0`) | 向后兼容的新功能 | `v1.2.0` |
| **MAJOR** (`vX.0.0`) | 不兼容的重大变更 | `v2.0.0` |

## Hotfix 流程（按需启用）

目前不需要 release 分支。如果以后客户报 bug 且无法升级到最新版，从对应的 v tag 拉 release 分支：

```bash
git checkout -b release/1.1 v1.1.1
# 在 release 分支上修复 → 打 dev tag → 测试 → GitHub Release v1.1.2 → ACR + NPM
```

## 一句话总结

手动打 `dev-*` tag 构建到 ghcr.io 供测试；测试通过后在 GitHub 点 Release 创建 `v*` tag，镜像推到 ACR 交付客户。**GitHub Release = 唯一的发布门禁。**
