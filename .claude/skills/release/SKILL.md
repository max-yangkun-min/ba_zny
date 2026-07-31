---
name: release
description: "按 Blade Agent 的永久规则建议并确认准确 tag，再执行 alpha、beta、正式版和旧版本 hotfix。用户提到发版、发布版本、发布 alpha/beta、正式版、hotfix、打版本 tag、创建 GitHub Release、决定下一个版本或监控发版结果时必须使用。"
---

# Blade Agent 发版

本 Skill 是项目分支与发版规则的唯一完整来源。收到发版请求时必须完整阅读，并先取得用户对完整 tag 的明确确认。

## 永久规则

### 分支与版本

- `main` 是唯一功能开发分支，所有功能和常规修复通过 PR 合入，禁止直接 push。
- 正式版只在明确 commit 上创建 tag，不预先创建 release 分支。
- 只有客户运行的旧版本确实需要 hotfix 时，才从该版本线最新正式 tag 创建 `release/X.Y`。修复原则上先进入 main，再通过独立 backport PR 进入维护线。
- `release/X.Y` 只接受正确性、崩溃、数据损坏、安全和严重性能问题的必要修复，不接功能、重构或无关依赖升级，也不合回 main。
- 采用标准 SemVer：不兼容的公共接口变更递增 major；向后兼容的新功能递增 minor；向后兼容的 bug 修复递增 patch。
- main 的同一开发周期依次使用 `vX.Y.Z-alpha.N`、`vX.Y.Z-beta.N`、`vX.Y.Z`。旧线正式 hotfix 递增 patch，不使用 `-hotfix.N`。
- alpha 和 beta 的 `N` 分别递增，允许不连续，但已经发布的 tag 不覆盖、不复用。
- Git tag 和镜像 tag 保留 `v` 前缀；SDK 包版本和运行时版本去掉 `v`。
- SemVer 只表达兼容性和成熟度，不新增 Server/SDK 版本相等校验；现有 `1.1.1` SDK 断点是唯一运行时版本断点。

### 发布结果

| 阶段 | GitHub | tag | 完整产物 |
|---|---|---|---|
| alpha | Pre-release | `vX.Y.Z-alpha.N` | GHCR、ACR、JavaScript SDK、Python SDK |
| beta | Pre-release | `vX.Y.Z-beta.N` | GHCR、ACR、JavaScript SDK、Python SDK |
| 正式版 | Release | `vX.Y.Z` | GHCR、ACR、JavaScript SDK、Python SDK |

- alpha、beta、正式版和旧线 hotfix 都从各自明确的 commit 重新构建，不提升或复用上一阶段镜像。
- 镜像和 SDK 使用同一版本号。NPM 主线分别使用 `alpha`、`beta`、`latest` dist-tag；旧维护线正式包使用 `maintenance`，避免把 `latest` 指回旧版本。PyPI alpha/beta 使用 prerelease 版本。
- 主应用镜像不提供 `latest`、`stable`、`beta` 等浮动分发 tag。
- 不增加 nightly、定时 alpha 或其他发布阶段。
- 镜像运行依赖 Blade OAuth 等完整部署配置，发布 CI 不启动镜像做健康检查。
- 主线正式版使用已经通过 beta 验证的同一 source SHA；旧线发布 target 使用对应 `release/X.Y`。
- 正式版和 hotfix 长期保留；beta 保留到对应版本线 EOL；alpha 保留到对应正式版发布并完成一个月观察期。删除历史预发布后仍不复用原 tag。
- EOL 记录在客户台账和交付文档中，不写入镜像运行时逻辑。hotfix 不延长所属版本线的支持期限。

## 建议并确认 tag

执行任何远端操作前收集真实状态：

```bash
git fetch origin --prune --tags
git status --short --branch
git branch -r --list 'origin/release/*'
gh release list --limit 100 --json tagName,isPrerelease,isDraft,publishedAt
gh run list --workflow app-image-release.yml --limit 50 \
  --json displayTitle,headSha,status,conclusion,createdAt
```

确定发布类型、建议的完整 tag、完整 source SHA 和产物范围：

- 用户给出合法的完整 tag 时，将它作为建议 tag；仍须说明校验理由并要求用户确认。
- 用户只说“发布新 alpha/beta”，且只有一个有效目标序列时，建议保持 `X.Y.Z` 不变，只递增对应的 `alpha.N` 或 `beta.N`。
- 正式版建议使用已通过 beta 验证的同一 source SHA，并去掉 `-beta.N`。
- hotfix 建议从用户指定的受支持 `release/X.Y` 最新正式版递增 patch。
- 用户已指出误发的 Release、tag 或 workflow 结果时，排除它，不得作为建议基准。
- 不根据改动规模擅自改变用户已经使用的目标版本主体。

目标版本线、有效预发布序列、source SHA、维护线或历史结果不唯一时，不得自行执行。应优先给出一个建议 tag，明确说明采用的假设和其他合理选择；信息不足以形成合法完整 tag 时，说明缺少什么并要求用户直接给出完整 tag。

统一使用以下确认格式：

```text
建议 tag：vX.Y.Z[-alpha.N|-beta.N]
理由：<版本序列或 SemVer 依据，以及关键假设>
source SHA：<40 位 commit SHA>
产物：GHCR、ACR、JavaScript SDK、Python SDK

请明确回复要发布的完整 tag；可以直接回复上述建议 tag，或给出另一个完整 tag。
```

即使建议结果唯一或用户最初已经指定 tag，也必须等待用户再次明确回复完整 tag。确认前停止，不得创建 Release、Pre-release 或 tag，也不得触发发布 workflow。

用户确认后，重新校验完整 tag、发布类型、source SHA 和上述永久规则。不一致时说明原因并重新建议，不执行远端操作。

## 执行发布

所有 GitHub 操作使用本地 `gh` CLI。`v*` tag 只能由 GitHub Release/Pre-release 创建，禁止手动 push。

### Alpha

alpha 不需要人工维护 Release Notes 文件，直接让 GitHub 生成说明：

```bash
gh release create vX.Y.Z-alpha.N \
  --target <40位commit SHA> \
  --title "vX.Y.Z-alpha.N" \
  --prerelease \
  --generate-notes
```

### Beta

beta 不需要人工维护 Release Notes 文件，直接让 GitHub 生成说明：

```bash
gh release create vX.Y.Z-beta.N \
  --target <已经完成alpha验证的40位commit SHA> \
  --title "vX.Y.Z-beta.N" \
  --prerelease \
  --generate-notes
```

### 正式版与正式 hotfix

创建中文 Release Notes 临时文件，再创建 GitHub Release：

```bash
gh release create vX.Y.Z \
  --target <已通过beta验证的commit或release/X.Y> \
  --title "vX.Y.Z" \
  --notes-file <release-notes-file>
```

正式 Release Notes 至少说明对应 commit、主要变更、镜像与 SDK、配置或协议变化、升级与恢复步骤、已知限制和本版本不包含的内容。

## 监控与完成

触发后找到对应 run 并持续监控：

```bash
gh run list --workflow app-image-release.yml --limit 10
gh run watch <run-id> --exit-status
gh run view <run-id> --log-failed
```

成功后报告版本和 source SHA、GHCR/ACR 镜像、JavaScript/Python SDK、GitHub Release/Pre-release 和 workflow 结果。

失败时分析日志。tag 或产物一旦发布，禁止覆盖或复用；修复后建议一个新 tag，并再次取得用户对完整 tag 的明确确认。
