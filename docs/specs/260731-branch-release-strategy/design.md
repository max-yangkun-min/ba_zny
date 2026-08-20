# 技术设计

> **已被取代。** 本文档记录 2026-07-31 当时的 SemVer + `release/X.Y` 方案，现行的三条线（beta / rc / LTS）规则见 `.claude/skills/release/SKILL.md`。

## 架构概览

本次改动将分支与发版规则收敛为两个层次：

1. `.claude/skills/release/SKILL.md` 是完整规则，也是智能体执行发版时的操作规程。
2. `CLAUDE.md`、`AGENTS.md` 是项目永久记忆，保存不可跳过的决策和 release Skill 入口。

CI 与规则保持一一对应：

```mermaid
flowchart LR
    A[GitHub Pre-release vX.Y.Z-alpha.N] --> D[app-image-release]
    B[GitHub Pre-release vX.Y.Z-beta.N] --> D
    C[GitHub Release vX.Y.Z] --> D
    D --> E[GHCR + ACR 镜像]
    D --> F[JavaScript + Python SDK]
```

项目继续采用“同一 commit 在 alpha、beta、正式版阶段分别重新构建”的决策，不把 beta digest 直接提升为正式版 digest。

## CI 设计

### 统一入口

`app-image-release.yml` 只由 GitHub Release `published` 事件触发：

- alpha 接受 `vX.Y.Z-alpha.N` GitHub Pre-release，NPM 使用 `alpha` dist-tag。
- beta 接受 `vX.Y.Z-beta.N` GitHub Pre-release，NPM 使用 `beta` dist-tag。
- 正式版接受 `vX.Y.Z` GitHub Release，NPM 使用 `latest`。
- 旧维护线正式 hotfix 使用 `maintenance` dist-tag，避免覆盖新主线的 `latest`。
- 三种阶段都构建 GHCR、ACR 多架构镜像，发布 NPM/PyPI SDK。
- 旧维护线的 target 使用 `release/X.Y`，仍走完整镜像与 SDK 流程，但不触发 sandbox 跟发。
- 旧维护线构建 SDK 时使用 main 上的当前发布工具，并让工具作用于目标 tag 的源码，避免旧 tag 缺少当前脚本。
- `v*` tag 只通过 GitHub Release 创建。

发布镜像依赖 Blade OAuth 等完整部署配置，CI 只构建和发布镜像，不启动镜像做健康检查。

## Skill 设计

release Skill 由“发版”“发布 beta/alpha/正式版”“hotfix”“打 tag”等语句触发。Skill 必须：

1. 完整读取 release Skill。
2. 拉取远端 tag、Release 和 workflow 历史。
3. 确定发布类型、源码 commit、准确版本、产物范围。
4. 给出建议的完整 tag 和理由，并要求用户明确确认要发布的完整 tag。
5. 只有收到用户确认的完整 tag 后，才使用本地 `gh` CLI 创建 Release/Pre-release 并监控 workflow 结果。

Skill 不实现版本数据库，不以代码强制团队约定。

## 文档与记忆

- README 提供面向贡献者的入口和四类发布形态概览。
- CLAUDE/AGENTS 保存不可跳过的发版记忆：读取 Skill、SemVer、建议 tag、说明理由并强制确认。
- 详细规则只在 release Skill 维护，避免多个长文档重复后漂移。

## 测试策略

- 使用 actionlint 校验所有修改的 GitHub Actions。
- 使用 skill-creator 的 `quick_validate.py` 校验 release Skill。
- 检查 CLAUDE/AGENTS 的发版规则语义一致。
- 使用 shell/正则样例验证 alpha、beta、正式版、非法 tag 和 maintenance 分支判断。
- 检查全部历史发版关键词，确认没有残留的 `dev-*`、`vX.Y.Z-hotfix.N` 或预发布绕过 GitHub Release 的规则。

## 安全考虑

- 每次发版都要求用户明确确认完整 tag，确认前不进行远端操作，避免不可恢复的误发 tag。
- 所有 GitHub 操作使用本机 `gh` 身份。
- 不新增运行时版本相等校验。
- 不把 EOL 日期或过期阻断逻辑写进镜像。
- 不通过 CI 状态机替代团队约定；远端 push、tag 和 Release 仍要求用户明确发版意图。
