---
name: release
description: "按 Blade Agent / Personal Agent 的独立发布规则执行发布：beta 默认递增且无需二次确认，RC、LTS 正式版和 LTS fix 正式发布先确认准确 tag。用户提到发版、发布版本、发布 beta/rc、正式版、hotfix、交付线、LTS、打版本 tag、创建 GitHub Release、决定下一个版本或监控发版结果时必须使用。"
---

# Blade Agent / Personal Agent 发版

本 Skill 是项目分支与发版规则的唯一完整来源。收到发版请求时必须完整阅读。只有用户明确要求实际发布时才创建 Release/tag 或触发发布 workflow；版本讨论、tag 核对和结果监控不构成发布授权。beta 默认按真实序列递增并直接执行，无需用户二次确认；RC、正式版和 LTS fix 正式发布仍须先取得用户对完整 tag 的明确确认。

## 产品与发布隔离

BA 与 PA 是同仓库的独立产品，**独立年月版本、独立发布**。下文三条线与 SDK dist-tag 规则描述 BA；不得把 PA Release 当成 BA Release，也不得要求两者版本相同。

| 产品 | Git / 镜像 tag | 发布入口 | 产物 |
|---|---|---|---|
| BA | `vYYMM.M.N[-beta.N/-rc.N]` | `app-image-release.yml` | BA、runner、JavaScript/Python SDK；沙盒按现有规则跟发 |
| PA | `pa-vYYMM.M.N[-beta.N/-rc.N]` | `personal-agent-image-release.yml` | GHCR/ACR 的 `personal-agent`，amd64 + arm64 |

PA major 为交付线年月（四位 YYMM，月份 01–12），minor/patch 与 beta/rc 序号在 **PA 自己的 tag 序列**内递增，不与 BA 共用计数。正式版用普通 Release，beta/rc 用 Pre-release；PA tag 与镜像 tag 保留完整 `pa-v` 前缀。主开发仍只进 main；需要独立 hotfix 落点时，PA 短期分支使用 `pa/rc/YYMM.N`，交付线分支使用 `pa/release/vYYMM`，不要占用 BA 的 rc/release 分支。

PA 发布从完整 source SHA 构建 PA 和同提交的 workspace agent-client，SDK 编进独立镜像；不触发 BA/runner、npm/PyPI SDK、沙盒或部署，不新增运行时版本相等校验。PA package.json 的私有包版本不是发版来源，Release tag 与 OCI version/revision 标签是镜像版本和源码依据。

PA 开发镜像手动触发 `personal-agent-image-release.yml`，输入普通分支和 amd64/arm64/both（默认 amd64）；标签为 `dev-<分支 slug>-<短 SHA>`。prepare 固定 SHA，全部架构都按同一 SHA 构建。正式 Release 固定双架构，两类入口均推送 `ghcr.io/blade-hq/personal-agent` 和 `registry.cn-beijing.aliyuncs.com/bladeai/personal-agent`，合并为无架构后缀的部署 tag，不提供 latest/stable/beta 浮动标签。

执行 PA 发布也须先读取真实 tags/releases，确认独立序列、完整 tag 与完整 source SHA；准确 tag 的执行与确认规则沿用本 Skill，beta 直接执行只在产品和目标序列唯一时适用。Git tag 只能通过 GitHub Release/Pre-release 创建，禁止手动 push；已发布 tag 不覆盖、不复用。PA 确认格式使用 `pa-v…`，产物仅列 PA GHCR/ACR，npm dist-tag 填“不发布 SDK”。创建 Release 时指定完整 SHA，并使用 `--latest=false`，避免 PA 抢占仓库 BA 的 Latest Release 标记。正式说明记录 source SHA、镜像、BA API 前提、数据/配置保留及恢复步骤。

PA 发布命令：`gh release create <校验后的 pa-v 完整 tag> --target <40 位 SHA> --latest=false`，beta/rc 加 `--prerelease`；正式版本使用中文说明文件，预发布可用 `--generate-notes`。监控 `personal-agent-image-release.yml` 对应 run，核验两仓库镜像及架构、source revision；失败后修复并建议新 PA tag，不覆盖已发布产物。完整 tag 的授权规则适用于实际发布，修改发布流水线或文档不等于发版请求。

## 三条线

| 线 | 节奏 | 受众 | tag 形态 |
|---|---|---|---|
| main | 随需，想打就打 | 研发自测 | `vYYMM.0.0-beta.N` |
| 短期版 | 两周 | 公司内部试用后上线公网 | `vYYMM.0.0-rc.N` |
| LTS | 两月 | 离线现场交付客户 | `vYYMM.0.0`、`vYYMM.M.N` |

beta 不限于 `.0.0`：LTS fix 在发正式版之前也先打 `vYYMM.M.N-beta.X` 验证，这是现行做法（`v2608.0.7-beta.1` 就是这么来的）。rc 只用于两周一发的短期版，永远是 `vYYMM.0.0-rc.N`。

三条线共用一条 CalVer 序列，排序天然正确：

```
2612.0.0-beta.9 < 2612.0.0-rc.0 < 2612.0.0 < 2612.0.1 < 2612.1.0 < 2702.0.0-beta.0
```

`beta.N` 和 `rc.N` 各自从 0 独立计数，互不影响。main 上 rc 之后继续打的 beta 排序会低于该 rc，这是已知且无害的：npm 走 dist-tag 指针不做范围解析，`pip install --pre` 拿到更稳的 rc 正是期望行为，镜像 tag 不参与排序。

## 永久规则

### 分支与版本

- `main` 是唯一功能开发分支，所有功能和常规修复通过 PR 合入，禁止直接 push。
- 版本号采用 CalVer `YYMM.MINOR.PATCH`。major 是这条线开始交付的年月（`2608` = 2026 年 8 月），**一个 major 就是一条交付线**。历史上的 `1.x` 已停止，不再新增 `1.x` 版本。
- **tag 必须是三段主体号 + 可选 `-beta.N` / `-rc.N`**。CI 有两道相同的正则强制这一点（`app-image-release.yml` 与 `v-tag-guard.yml`）：`^v(0|[1-9][0-9]*)[.](0|[1-9][0-9]*)[.](0|[1-9][0-9]*)(-(beta|rc)[.](0|[1-9][0-9]*))?$`。`v2608.1`、`v2610-rc.1` 这类少段写法会被直接拒绝。
- **`-alpha.N` 已停用**，CI 拒绝新的 alpha tag。历史 alpha tag 和 npm 的 `alpha` dist-tag 保留不删、不复用、不维护。停用的代价是重跑某个历史 alpha Release 会被正则拒绝，这属于可接受的罕见操作。
- `beta.N` 和 `rc.N` 各自递增，允许不连续，但已经发布的 tag 不覆盖、不复用。打之前先 `git fetch origin --tags` 确认当前最大号——beta 可能来自 main，也可能来自短期版 hotfix，序号是全局的。不使用 `-hotfix.N`。
- Git tag 和镜像 tag 保留 `v` 前缀；SDK 包版本和运行时版本去掉 `v`。
- 版本号只表达交付线和成熟度，不新增 Server/SDK 版本相等校验；现有 `1.1.1` SDK 断点是唯一运行时版本断点。CI 里那段断点判断对 CalVer 天然通过，不要去改它。

### 分支形态

- **`main`**：功能开发。研发自测直接在 main 上打 `vYYMM.0.0-beta.N`。
- **`rc/YYMM.N`**：每两周从 main 切一条，短生命周期，在这个点发 `vYYMM.0.0-rc.N`。**它存在的唯一目的是给 hotfix 一个落脚点**——rc 上公网后出问题，在这条分支上 cherry-pick 修复、发下一个 rc，不带 main 这两周的新功能。直接在 main 上打 rc 就没有这个能力。发完不删也不维护。
- **`release/vYYMM`**：LTS 转正后从正式版 tag 建的常驻分支（如 `release/v2610`）。之后这条线只收 fix，递增 patch（`v2608.0.1`、`v2608.0.2`）。确有一个不得不加的小功能时递增 minor（`v2608.1.0`），但这是例外不是常态。2610 之前的 `2608` 分支沿用旧命名，不改名。
- 交付线分支只接受正确性、崩溃、数据损坏、安全和严重性能问题的必要修复，不接重构或无关依赖升级。

### 两周周期

1. 从 main 切 `rc/YYMM.N`，发 `vYYMM.0.0-rc.N`（Pre-release）。
2. **先只在公司内部部署**，观察。
3. 通过后同一个产物上线公网。**不发新版本号**——上公网是部署动作，不是发布动作。
4. 期间发现问题：先进 main 修复，再 cherry-pick 到 `rc/YYMM.N`，发 `rc.N+1`。
5. 下个周期从 main 重新切分支，序号接着往下（被 hotfix 占用的号跳过）。

### 两月转正

- 第四个 rc 在公网跑满两周且没有未决问题后**原地转正**：用**它那个已经在公网跑过的 SHA** 发 `vYYMM.0.0`，**不从 main 重新取**。否则 LTS 的内容是转正当天从 main 抓的一把，没有被真实用户验证过。
- 转正后建常驻分支：`git push origin 'refs/tags/vYYMM.0.0^{commit}:refs/heads/release/vYYMM'`。
- LTS 内容由两周节奏决定，不接受「再多稳一周」。想多稳一周通常说明这个版本本来就不该转正。

### LTS 指针

**任何时刻恰好一条线是当前 LTS，只有它能占住 npm `latest`。**

判定按 major 大小，不按发布时间：发布正式版（含 fix）时，只有它的 major **不小于所有已发布正式版的 major** 才写 `latest`，否则写 `maintenance`。这段逻辑在 `app-image-release.yml` 的 prepare job 里，**不要改回按分支名或发布时间判定**——按发布时间判定会让「新线转正后旧线再发一个 fix」把 `latest` 拉回旧交付线，交付同事默认 `npm i` 装到错误的线上，全程无报错。

三个 dist-tag 对应三条线：

| dist-tag | 指向 | 谁在用 |
|---|---|---|
| `latest` | 当前 LTS | 交付同事，默认命中 |
| `next` | 最新 rc | 公网第三方接入方 |
| `beta` | 最新 beta | 研发 |

**默认路径必须落在当前 LTS 上。** 交付同事和他们的 CC/Codex 不读文档、不跑技能，敲的就是 `npm i @blade-hq/agent-client` 和 `pip install blade-agent-kit`。任何改动先问一句「会不会让这两行的结果变」。

不要为了「不让人无脑装」去删 `latest`：npm 解析不到 latest 会直接报错，而智能体遇到 install 失败不会停下来问人，它会从版本列表里自己挑一个装上，结果更不可控。

### 回流

- **所有修复先进 main**，通过 PR。禁止在 `rc/*` 或 `release/v*` 分支上原创修复。
- 要进短期线：从 main cherry-pick 到当前 `rc/*`。
- 要进 LTS：**必须先确认它已经在当前短期版里**，或显式说明为什么对短期线不适用。

强制顺序，不强制路径。目的是让「进了 LTS 的修复一定也在跑着的短期版里」可以机械检查，避免给厂内客户修好了、公网用户还在踩。

### 发布结果

| 阶段 | GitHub | tag | 发布分支 | npm dist-tag | 完整产物 |
|---|---|---|---|---|---|
| 研发自测 | Pre-release | `vYYMM.0.0-beta.N` | main | `beta` | GHCR、ACR、JavaScript SDK、Python SDK |
| LTS fix 验证 | Pre-release | `vYYMM.M.N-beta.X` | `release/vYYMM` | `beta` | GHCR、ACR、JavaScript SDK、Python SDK |
| 短期版 | Pre-release | `vYYMM.0.0-rc.N` | `rc/YYMM.N` | `next` | GHCR、ACR、JavaScript SDK、Python SDK |
| LTS 首发 | Release | `vYYMM.0.0` | 最后一个 rc 的 SHA | `latest` | GHCR、ACR、JavaScript SDK、Python SDK |
| LTS fix | Release | `vYYMM.M.N` | `release/vYYMM` | `latest` 或 `maintenance` | GHCR、ACR、JavaScript SDK、Python SDK |

- 每个阶段都从各自明确的 commit 重新构建，不提升或复用上一阶段镜像。唯一例外是 LTS 首发必须用最后一个 rc 的同一 SHA（重新构建，但 source 相同）。
- 镜像和 SDK 使用同一版本号。**npm dist-tag 由 CI 自动决定**，发布命令写死在 workflow 里。不要手工 `npm publish` 或 `npm dist-tag add`。PyPI 的 beta/rc 是 prerelease 版本，pip 默认跳过，无需额外渠道。
- 只有 `agent-kit-python/` 目录下的 `blade-agent-kit` 一个包发到 PyPI（**包名是 `blade-agent-kit`，不是目录名**）；npm 只发 `@blade-hq/agent-client` 和 `@blade-hq/agent-react`。仓库里其它 `pyproject.toml` 的 `version = "0.1.0"` 是 workspace 占位，不参与发版，也不需要跟着改。
- **接入方按 `GET /api/version` 返回的版本钉死 SDK**，不依赖 npm `latest`。但交付同事用 CC/Codex 在自己机器上开发时不会跑到那个技能，所以 dist-tag 指向哪里仍然是实打实的第一道防线。
- 主应用镜像不提供 `latest`、`stable`、`beta` 等浮动分发 tag。厂内交付走事先构建好的确定离线包。
- 不增加 nightly、定时发布或其他发布阶段。
- 镜像运行依赖 Blade OAuth 等完整部署配置，发布 CI 不启动镜像做健康检查。
- 正式版和 fix 长期保留；rc 保留到对应 LTS EOL；beta 保留到对应 LTS 发布并完成一个月观察期。删除历史预发布后仍不复用原 tag。
- EOL 记录在客户台账和交付文档中，不写入镜像运行时逻辑。fix 不延长所属交付线的支持期限。

### 沙盒镜像跟发

`sandbox-followup` 判断 `docker/sandbox-images/` 有没有变更，有就用本次应用正式版号打 `sandbox-vYYMM.M.N` tag 并跟发。

变更检测基准用从本次发布 commit 可达的最新 sandbox tag（`git tag --merged HEAD`）。用全局最高的那个，会把「本条线还没有另一条线的沙盒改动」也算成变更，于是拿本条线的旧沙盒内容打出更高的版本号——版本号前进、内容回退，不报错。

版本号直接取本次应用 Release 的完整版本号，不再从全局最高沙盒 tag 推导。历史 `sandbox-v0.0.x` tag 保留；沙盒未变更时不创建新 tag。当前 workflow 仅为非 maintenance 的正式版跟发，预发布和旧交付线 fix 不触发。

## 建议并确认 tag

执行任何远端操作前收集真实状态：

```bash
git fetch origin --prune --tags
git status --short --branch
git branch -r --list 'origin/release/v*' 'origin/[0-9][0-9][0-9][0-9]'
git branch -r --list 'origin/rc/*'
gh release list --limit 100 --json tagName,isPrerelease,isDraft,publishedAt
gh run list --workflow app-image-release.yml --limit 50 \
  --json displayTitle,headSha,status,conclusion,createdAt
```

确定发布类型、建议的完整 tag、完整 source SHA 和产物范围：

- 用户明确要求发布并给出合法的完整 beta tag 时，校验序列、source SHA 和发布分支后直接执行，无需二次确认；其他发布类型将完整 tag 作为建议，说明校验理由并要求用户确认。
- 用户要求发布 beta（如「发 beta 版本」「发送下一个 beta 版本」）且未指定完整 tag 时，读取真实已发布 tag，直接在当前目标序列的最大 `beta.N` 后递增 1 并执行，无需用户二次确认。目标序列、source SHA 或分支不唯一时先澄清，不擅自切换版本主体或发布类型。
- LTS 首发建议使用最后一个 rc 的同一 source SHA，并去掉 `-rc.N`。
- LTS fix 建议从用户指定的受支持 `release/vYYMM` 分支最新正式版递增 patch，target 用该分支。
- 用户已指出误发的 Release、tag 或 workflow 结果时，排除它，不得作为建议基准。
- 不根据改动规模擅自改变用户已经使用的目标版本主体。

目标交付线、有效预发布序列、source SHA、发布分支或历史结果不唯一时，不得自行执行。应优先给出一个建议 tag，明确说明采用的假设和其他合理选择；信息不足以形成合法完整 tag 时，说明缺少什么并要求用户直接给出完整 tag。

beta 执行前说明完整 tag、序列依据、source SHA、发布分支和产物，不等待二次确认。需要用户确认的其他发布类型使用以下格式：

```text
建议 tag：vYYMM.MINOR.PATCH[-beta.N|-rc.N]
理由：<交付线与版本序列依据，以及关键假设>
source SHA：<40 位 commit SHA>
发布分支：<main、rc/YYMM.N 或 release/vYYMM>
npm dist-tag：<beta、next、latest 或 maintenance>
产物：GHCR、ACR、JavaScript SDK、Python SDK

请明确回复要发布的完整 tag；可以直接回复上述建议 tag，或给出另一个完整 tag。
```

RC、正式版和 LTS fix 正式发布即使建议结果唯一或用户最初已经指定 tag，也必须等待用户再次明确回复完整 tag。确认前停止，不得创建 Release、Pre-release 或 tag，也不得触发发布 workflow。beta 不适用这项二次确认要求。

执行前（需要确认的发布类型在用户确认后），重新校验完整 tag、发布类型、source SHA 和上述永久规则。不一致时说明原因并重新建议，不执行远端操作。

## 执行发布

所有 GitHub 操作使用本地 `gh` CLI。`v*` tag 只能由 GitHub Release/Pre-release 创建，禁止手动 push。

### Beta（研发自测）

不需要人工维护 Release Notes，直接让 GitHub 生成说明：

```bash
gh release create vYYMM.0.0-beta.N \
  --target <40位commit SHA> \
  --title "vYYMM.0.0-beta.N" \
  --prerelease \
  --generate-notes
```

### RC（两周一发的短期版）

先从 main 切分支，再从这个分支发布：

```bash
git fetch origin main
git branch rc/YYMM.N origin/main && git push origin rc/YYMM.N

gh release create vYYMM.0.0-rc.N \
  --target rc/YYMM.N \
  --title "vYYMM.0.0-rc.N" \
  --prerelease \
  --generate-notes
```

同一个 rc 出现问题需要 hotfix 时，修复先进 main，再 cherry-pick 到 `rc/YYMM.N`，然后从同一分支发下一个 rc 号。

### LTS 首发

创建中文 Release Notes 临时文件，再创建 GitHub Release。**source SHA 必须是最后一个 rc 的那个**：

```bash
gh release create vYYMM.0.0 \
  --target <最后一个rc的40位commit SHA> \
  --title "vYYMM.0.0" \
  --notes-file <release-notes-file>
```

发布成功后从该 tag 创建常驻交付线分支：

```bash
git push origin 'refs/tags/vYYMM.0.0^{commit}:refs/heads/release/vYYMM'
```

新 LTS 转正当天，上一条线自动退成 `maintenance`（CI 按 major 判定，无需人工干预）。但仍要确认一次 npm dist-tag 的实际结果符合预期。

### LTS fix

```bash
gh release create vYYMM.M.N \
  --target release/vYYMM \
  --title "vYYMM.M.N" \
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

成功后报告版本和 source SHA、GHCR/ACR 镜像、JavaScript/Python SDK、npm dist-tag 实际归属、GitHub Release/Pre-release 和 workflow 结果。

失败时分析日志。tag 或产物一旦发布，禁止覆盖或复用；修复后使用新 tag，按上述发布类型的执行与确认规则处理，不覆盖已发布产物。
