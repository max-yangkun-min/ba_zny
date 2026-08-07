---
name: release
description: "按 Blade Agent 的永久规则建议并确认准确 tag，再执行 alpha、beta、新交付线正式版和交付线 fix。用户提到发版、发布版本、发布 alpha/beta、正式版、hotfix、交付线、打版本 tag、创建 GitHub Release、决定下一个版本或监控发版结果时必须使用。"
---

# Blade Agent 发版

本 Skill 是项目分支与发版规则的唯一完整来源。收到发版请求时必须完整阅读，并先取得用户对完整 tag 的明确确认。

## 永久规则

### 分支与版本

- `main` 是唯一功能开发分支，所有功能和常规修复通过 PR 合入，禁止直接 push。
- 版本号采用 CalVer `YYMM.MINOR.PATCH`。major 是这条线开始交付的年月（`2608` = 2026 年 8 月），**一个 major 就是一条交付线**。历史上的 `1.x` 已停止，不再新增 `1.x` 版本。
- **tag 必须是三段**。CI 有两道相同的正则强制这一点（`app-image-release.yml` 与 `v-tag-guard.yml`）：`^v(0|[1-9][0-9]*)[.](0|[1-9][0-9]*)[.](0|[1-9][0-9]*)(-(alpha|beta)[.](0|[1-9][0-9]*))?$`。`v2608.1`、`v2610-beta.1` 这类少段写法会被直接拒绝。
- main 上开发下一条交付线，依次使用 `vYYMM.0.0-alpha.N`、`vYYMM.0.0-beta.N`、`vYYMM.0.0`。
- 交付线正式版发布后，从该 tag 创建常驻分支，**分支名就是 major**（如 `2608`）。之后这条线只收 fix，递增 patch：`v2608.0.1`、`v2608.0.2`。确有一个不得不加的小功能时递增 minor（`v2608.1.0`），但这是例外不是常态。
- 交付线分支只接受正确性、崩溃、数据损坏、安全和严重性能问题的必要修复，不接重构或无关依赖升级。修复先进 main，再通过独立 backport PR 进入交付线分支，避免下一条线丢掉修复。
- **交付线分支名不要写成 `release/X.Y`**。CI 用 `^release/[0-9]+[.][0-9]+$` 判定「旧维护线」并把 npm dist-tag 从 `latest` 改成 `maintenance`。当前正在交付的线必须占住 `latest`。
- alpha 和 beta 的 `N` 分别递增，允许不连续，但已经发布的 tag 不覆盖、不复用。不使用 `-hotfix.N`。
- Git tag 和镜像 tag 保留 `v` 前缀；SDK 包版本和运行时版本去掉 `v`。
- 版本号只表达交付线和成熟度，不新增 Server/SDK 版本相等校验；现有 `1.1.1` SDK 断点是唯一运行时版本断点。CI 里那段断点判断对 CalVer 天然通过，不要去改它。

### 发布结果

| 阶段 | GitHub | tag | 发布分支 | 完整产物 |
|---|---|---|---|---|
| alpha | Pre-release | `vYYMM.0.0-alpha.N` | main | GHCR、ACR、JavaScript SDK、Python SDK |
| beta | Pre-release | `vYYMM.0.0-beta.N` | main | GHCR、ACR、JavaScript SDK、Python SDK |
| 新交付线正式版 | Release | `vYYMM.0.0` | main | GHCR、ACR、JavaScript SDK、Python SDK |
| 交付线 fix | Release | `vYYMM.0.N` | `YYMM` | GHCR、ACR、JavaScript SDK、Python SDK |

- alpha、beta、正式版和交付线 fix 都从各自明确的 commit 重新构建，不提升或复用上一阶段镜像。
- 镜像和 SDK 使用同一版本号。**npm dist-tag 由 CI 按版本后缀和 target 分支自动决定**（`-alpha.N` → `alpha`，`-beta.N` → `beta`，`release/X.Y` 上的正式版 → `maintenance`，其余正式版 → `latest`），发布命令写死在 workflow 里。不要手工 `npm publish` 或 `npm dist-tag add`。PyPI alpha/beta 使用 prerelease 版本，pip 默认跳过，无需额外渠道。
- 只有 `agent-kit-python` 一个包发到 PyPI；npm 只发 `@blade-hq/agent-client` 和 `@blade-hq/agent-react`。仓库里其它 `pyproject.toml` 的 `version = "0.1.0"` 是 workspace 占位，不参与发版，也不需要跟着改。
- **接入方按 `GET /api/version` 返回的版本钉死 SDK**，不依赖 npm `latest`。所以 dist-tag 指向哪里不影响接入流程，但仍要保证当前交付线占住 `latest`，避免 npm 页面显示与实际交付线不符。
- 主应用镜像不提供 `latest`、`stable`、`beta` 等浮动分发 tag。
- 不增加 nightly、定时 alpha 或其他发布阶段。
- 镜像运行依赖 Blade OAuth 等完整部署配置，发布 CI 不启动镜像做健康检查。
- 新交付线正式版使用已经通过 beta 验证的同一 source SHA；交付线 fix 的 target 使用对应的 `YYMM` 分支。
- 正式版和 fix 长期保留；beta 保留到对应交付线 EOL；alpha 保留到对应正式版发布并完成一个月观察期。删除历史预发布后仍不复用原 tag。
- EOL 记录在客户台账和交付文档中，不写入镜像运行时逻辑。fix 不延长所属交付线的支持期限。

### 双线并行期间的两个已知问题

从旧交付线还在收 fix、main 同时在做下一条线开始，下面两件事会静默出错，发布前必须确认：

- **沙盒镜像跟发会算错基准。** `sandbox-followup` 用 `git diff <最新 sandbox-v* tag> HEAD -- docker/sandbox-images/` 判断有无变更。main 上打的 sandbox tag 比交付线分叉点新时，「交付线缺少 main 的沙盒改动」也会被算成变更，于是用交付线的旧沙盒内容打出一个更高的 sandbox 版本号——版本号前进、内容回退，不报错。**在交付线上发 fix 前，先确认本次是否真的动了 `docker/sandbox-images/`；没动就要盯着这个 job 有没有误触发。**
- **下一条线转正后，旧线的 fix 会把 npm `latest` 拉回旧版本。** 例如 `2610.0.0` 发布后再发 `2608.0.5`，因为 `2608` 分支名不匹配 `release/X.Y`，CI 仍判为主线并把 `latest` 指向 `2608.0.5`。**新交付线转正时必须先决定旧线的 dist-tag 归属再继续发它的 fix**，否则会静默降级所有按 `latest` 安装的用户。

## 建议并确认 tag

执行任何远端操作前收集真实状态：

```bash
git fetch origin --prune --tags
git status --short --branch
git branch -r --list 'origin/[0-9][0-9][0-9][0-9]'
gh release list --limit 100 --json tagName,isPrerelease,isDraft,publishedAt
gh run list --workflow app-image-release.yml --limit 50 \
  --json displayTitle,headSha,status,conclusion,createdAt
```

确定发布类型、建议的完整 tag、完整 source SHA 和产物范围：

- 用户给出合法的完整 tag 时，将它作为建议 tag；仍须说明校验理由并要求用户确认。
- 用户只说“发布新 alpha/beta”，且只有一个有效目标序列时，建议保持 `YYMM.0.0` 不变，只递增对应的 `alpha.N` 或 `beta.N`。
- 正式版建议使用已通过 beta 验证的同一 source SHA，并去掉 `-beta.N`。
- 交付线 fix 建议从用户指定的受支持 `YYMM` 分支最新正式版递增 patch，target 用该分支。
- 用户已指出误发的 Release、tag 或 workflow 结果时，排除它，不得作为建议基准。
- 不根据改动规模擅自改变用户已经使用的目标版本主体。

目标交付线、有效预发布序列、source SHA、发布分支或历史结果不唯一时，不得自行执行。应优先给出一个建议 tag，明确说明采用的假设和其他合理选择；信息不足以形成合法完整 tag 时，说明缺少什么并要求用户直接给出完整 tag。

统一使用以下确认格式：

```text
建议 tag：vYYMM.MINOR.PATCH[-alpha.N|-beta.N]
理由：<交付线与版本序列依据，以及关键假设>
source SHA：<40 位 commit SHA>
发布分支：<main 或 YYMM>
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
gh release create vYYMM.0.0-alpha.N \
  --target <40位commit SHA> \
  --title "vYYMM.0.0-alpha.N" \
  --prerelease \
  --generate-notes
```

### Beta

beta 不需要人工维护 Release Notes 文件，直接让 GitHub 生成说明：

```bash
gh release create vYYMM.0.0-beta.N \
  --target <已经完成alpha验证的40位commit SHA> \
  --title "vYYMM.0.0-beta.N" \
  --prerelease \
  --generate-notes
```

### 新交付线正式版

创建中文 Release Notes 临时文件，再创建 GitHub Release：

```bash
gh release create vYYMM.0.0 \
  --target <已通过beta验证的40位commit SHA> \
  --title "vYYMM.0.0" \
  --notes-file <release-notes-file>
```

发布成功后从该 tag 创建常驻交付线分支，之后这条线的 fix 都发在这个分支上：

```bash
git branch YYMM vYYMM.0.0 && git push origin YYMM
```

### 交付线 fix

```bash
gh release create vYYMM.0.N \
  --target YYMM \
  --title "vYYMM.0.N" \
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
