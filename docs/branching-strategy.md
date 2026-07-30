# 分支与版本策略

## 核心思路

**只有在 GitHub 上点 Release，镜像才会推到阿里云（ACR）。**

- 开发者手动打 `dev-YYYYMMDD-<sha>` tag → CI 构建 → **ghcr.io**
- 研发拉 ghcr.io 镜像测试，确认没问题
- 在 GitHub 上对同一个 commit 点 **Create Release**，填 `vX.Y.Z` → CI 构建镜像并发布同版本 SDK → **ghcr.io + ACR + NPM**

**版本号采用标准 SemVer：`vX.Y.Z` 是正式版，`vX.Y.Z-beta.N` 是它的 beta 预发布。** 详见下面的[版本号规则](#版本号规则)。

只有一个分支（main），没有 release 分支。等以后需要在旧版本上 hotfix 时，再从 v tag 拉分支。

## Tag 类型

| Tag 格式 | 谁创建 | CI 推到哪 | 用途 | 示例 |
|---|---|---|---|---|
| `dev-YYYYMMDD-<sha>` | 开发者手动打 | ghcr.io | 内部测试 | `dev-20260626-abc1234` |
| `vX.Y.Z-beta.N` | 只能通过 GitHub Release 自动创建 | ghcr.io + ACR + NPM(beta) | **beta**，内部试用 | `v1.3.0-beta.1` |
| `vX.Y.Z` | 只能通过 GitHub Release 自动创建 | ghcr.io + ACR + NPM(latest) | **正式版**，交付客户 | `v1.3.0` |

## 全景图

```
main ──→ PR merge ──→ PR merge ──→ PR merge ──→ PR merge ──→ ...
               │                            │
          觉得值得测一下                积累够了，准备交付
               │                            │
          手动打 tag                    手动打 tag
      dev-20260610-abc1234          dev-20260626-def5678
          CI → ghcr                    CI → ghcr
               │                            │
          研发拉镜像测试               研发拉镜像测试
          测试通过 ✅                   完整回归通过 ✅
               │                            │
 GitHub Release v1.3.0-beta.1     GitHub Release v1.3.0 (正式版)
       勾 Pre-release                 不勾 Pre-release
       (同一个 commit)                (同一个 commit)
          CI → ghcr + ACR            CI → ghcr + ACR
       NPM dist-tag: beta          NPM dist-tag: latest
               │                            │
          内部/试用环境                 交付客户
```

## CI 触发规则

| 事件 | 镜像 Tag | 推到哪 | 说明 |
|---|---|---|---|
| tag push `dev-*` | `dev-20260626-abc1234` | ghcr.io | 开发者手动打 tag 触发 |
| GitHub Release | `v1.3.0-beta.1` / `v1.3.0` | ghcr.io + ACR + NPM | 在 GitHub 上点 Release 触发 |

镜像侧 CI 不区分 beta 和正式版：只要是 `v*` Release，beta 同样会推 ghcr.io 和 ACR，靠版本号和 GitHub `Pre-release` 标记区分。**发布 beta 时必须勾选 `Pre-release`**，这样 GitHub 的 `Latest` 才会继续指向上一个正式版。

SDK 包侧则由 CI 按版本号自动分流，不依赖 `Pre-release` 勾选：

| 渠道 | beta（`1.3.0-beta.1`） | 正式版（`1.3.0`） |
|---|---|---|
| npm dist-tag | `beta`，`npm i @blade-hq/agent-client` 装不到 | `latest` |
| npm 版本范围 | `^1.2.0` 不匹配（SemVer 规定 prerelease 需显式 opt-in） | 正常匹配 |
| PyPI | PEP 440 规范化成 `1.3.0b1`，`pip install` 默认跳过 prerelease | 正常安装 |

也就是说，**外部接入方要装到 beta 必须显式指定**——`npm i @blade-hq/agent-client@beta`（或写全版本号）、`pip install --pre blade-agent-kit`——不会误装。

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

在 GitHub Releases 页面，选同一个 commit，填 tag，点 Publish。CI 检测到 Release 事件 → 用该 tag 同时构建镜像并发布同版本 SDK → 推 ghcr.io + ACR + NPM。

- 发 **beta**（`vX.Y.Z-beta.N`）：**勾选 `Set as a pre-release`**，不要勾 `Set as the latest release`。
- 发 **正式版**（`vX.Y.Z`）：不勾 `Pre-release`，让它成为 `Latest`。

### 4. 记录发货信息

只有正式版才登记发货。客户名 → v1.3.0 → 发货日期（飞书多维表格或 deployments.json）

## 版本号规则

标准 SemVer：`v<major>.<minor>.<patch>`，可选 `-beta.<n>` 预发布后缀。

| 位 | 何时升 | 示例 |
|---|---|---|
| **MAJOR** (`X`) | 不兼容的重大变更 | `v2.0.0` |
| **MINOR** (`Y`) | **接口变更**——SDK、REST API、Socket.IO 事件协议新增或调整 | `v1.3.0` |
| **PATCH** (`Z`) | bug 修复和不涉及接口的改动 | `v1.2.4` |
| **`-beta.N`** | 任何正式版发布前的预发布验证；同一个正式版可以连发多个 beta | `v1.3.0-beta.1` |

**beta 是它所指向的那个正式版的预演**，不是正式版之后的补丁。`v1.3.0-beta.1` 先于 `v1.3.0` 发布，验证通过后把后缀去掉发正式版，两者版本号主体一致：

```
v1.2.3          正式版，交付客户
  │
  ├─ v1.3.0-beta.1   beta，内部试用
  ├─ v1.3.0-beta.2   beta，修掉 beta.1 暴露的问题
  ↓
v1.3.0          正式版（beta 验证过的同一批改动），交付客户
```

SemVer 规定 `1.3.0-beta.1 < 1.3.0`，所以版本号排序、npm 范围解析、PyPI prerelease 过滤都会自动做对的事，不需要额外约定。

| 版本形态 | 含义 | GitHub 标记 | 能否交付客户 |
|---|---|---|---|
| `vX.Y.Z` | **production ready 正式版**，已过完整回归 | `Latest` | ✅ 可以 |
| `vX.Y.Z-beta.N` | **beta**，改动已合入但未过完整回归 | `Pre-release` | ❌ 只给内部和试用 |
| `vX.Y.Z-hotfix.N` | **旧版本 hotfix**，从对应 `vX.Y.Z` tag 拉分支，只补必要修复 | `Pre-release` | ✅ 仅发布镜像，不发布 SDK 包 |

## Hotfix 流程（按需启用）

目前不需要 release 分支。如果以后客户报 bug 且无法升级到最新版，从对应的 v tag 拉 release 分支：

```bash
git checkout -b release/1.2 v1.2.3
# 在 release 分支上修复 → 打 dev tag → 测试
# → 先发 beta 验证（可选）→ GitHub Release v1.2.4-beta.1 (Pre-release)
# → 验证通过发正式版 → GitHub Release v1.2.4 → ACR + NPM
```

仍处于当前发布线时，hotfix 走 PATCH 位即可（`v1.2.4`），不会和主线的
MINOR（`v1.3.0`）撞车。若主线已前进、需要修复旧版本，则从旧 tag 拉
`hotfix/*` 分支，并以 `vX.Y.Z-hotfix.N` 发布 Pre-release；该版本只发布
应用镜像，不发布 NPM/PyPI SDK 包，也不触发沙盒镜像跟发。

## 一句话总结

手动打 `dev-*` tag 构建到 ghcr.io 供测试；验证后在 GitHub 点 Release 创建 `v*` tag。**带 `-beta.N` 后缀的是 beta（勾 Pre-release，SDK 发到 npm `beta` 渠道，内部试用），不带后缀的是正式版（交付客户）。GitHub Release = 唯一的发布门禁。**
