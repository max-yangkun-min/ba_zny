# R20 配置与依赖所有权（#3260 / #3240）

基线：47223bb（含 R05/R06）；只在 cloud worktree 实施，无远程写入、发布或生产配置修改。

## 依赖消费者与工具链

- `apps/web/src` 的 query provider、数据 hooks、桌面/移动入口及测试直接 import `@tanstack/react-query`；`web/scripts` 和根配置不存在直接消费者。将 `^5.95.2` 从 Web workspace 根运行依赖移动到 `@agent/web`，保留 lockfile 的 `5.95.2(react@19.2.4)`，不升级包或重算其余 resolution。扩展已有自己的声明，不受影响。
- 根的其它运行依赖不在本项范围，不因本次检查顺手删除。
- `public-api-report.mjs` 通过 TS5 JavaScript compiler API 枚举声明；SDK 的 `typescript-native`（TS7）负责 typecheck/build:dts，Web 使用自己的 TS7。两个工具实现有意共存，不能机械统一版本。

## 打包消费者

`pnpm sdk:pack:check` 复用 `examples-pack.mjs` → `prepare-sdk-publish.mjs` 的现有 release 目录和 npm tarball 流程，不新增发布器、不运行 npm publish。prepare 脚本会处理 app-preview，所以 examples 构建清单补齐存在的 app-preview，避免干净 checkout 缺 dist。

小消费者安装这两个实际 tarball 到仓库外临时目录，将已安装的相同 React/ReactDOM peer 版本及其 scheduler 依赖本地打包，再用 npm 离线安装（不依赖 registry metadata），不依赖 workspace 链接。esbuild 遍历 public、第一方 internal、rich-input 的实际 JS graph 以及三个 CSS 子路径；TS5 检查同五个入口的 dist declaration resolution。所有解析文件必须属于临时消费者，防止根幽灵依赖与 workspace 源码兜底。

internal 仅作为内置 Web/扩展需要的第一方 smoke，不纳入 public-api.md，不承诺跨版本兼容。rich-input/CSS 使用现有 exports，不扩大出口。

配置清单、真实默认值和 unset/empty/explicit 测试见 `r20-config.md`。没有真实 runner toggle 时不制造新开关；R08 的 resync/Skill 配置不在本项改动范围。

## 验证记录

- pnpm 10.33.0 frozen-lockfile + offline install：通过，共享缓存 `/workspace/shared/pnpm-store`（仅本地验证设置）
- public API reports（三个 SDK）：通过
- Web production build、dist 与首屏静态依赖门禁：通过，dist 35.1 MB
- Web typecheck：两次退出 137（包括 512 MiB Go memory limit），随后确认 /tmp tmpfs 空间压力；不当作代码失败或记为通过，由 integration 集中复核
- 打包消费者：通过。shared overlay TMPDIR 中构建 release 目录、npm pack 两个真实 SDK tarball，再离线安装并验证 JS/declarations/CSS graph。consumer log 保留在本地验证目录
- mutation：从真实 agent-react tarball 临时删除 rich-input export，consumer 必须失败；esbuild 报告无法解析该入口，退出 1
- local_check：首次默认 uv tools 路径只读；改用共享目录后开始 559 native modules 检查，按 parent 要求停止以避免并发资源压力（退出 130）。完整 aggregate 将由 integration 集中验证；不绕过 hooks 提交
- 本项以 patch 交付，集中验证结果见 integration-validation.md；不把单工作线的中止检查记为通过

## 严格声明图补验

review 指出原检查只验证 declaration entry resolution。补入同一个 tarball consumer 的最小 TS 使用者：公开值出口与第一方 internal/rich-input type-only imports，strict=true、skipLibCheck=false；所有声明文件只能来自临时消费者或当前 TS5 的标准库。React/ReactDOM 的声明及 csstype 使用已安装版本本地打包，不添加 workspace 源码兜底。

真实 tarball 严格检查失败，共 13 个 TS2307：agent-react 的声明引用未随包交付的 @blade-hq/ui/components/collapsible 与 Tiptap 类型；agent-client 携带的 arktype 声明引用 buffer 类型。JS/CSS 与入口解析此前通过不代表声明图可消费。本次只强化检查并向 parent 报告，不升级或扩大生产打包规则；该检查先暴露问题，随后由负责人制定下述最小修复并完成验证。

## 已验证的最小打包修复

- reasoning wrapper 的 props 改为对应公开 Radix primitive 的 ComponentProps，仅修改类型来源；新增已有锁定版本的直接依赖 collapsible 1.1.12、Tiptap core 3.20.4。JS 渲染实现不变。
- prepare-sdk-publish 使用 TS5 从 published type export roots 遍历到的本包声明中读取 import/import-type 依赖。JS 已内联但声明仍引用的直接依赖保留，并复用既有离线依赖 collector 随 tarball 交付；声明直接引用未声明依赖会明确失败。不扫描未公开的 embed/helper declaration roots，不把 private UI 源码打入发布包。
- Node 类型环境明确：agent-react 的 devDependency 固定已有 @types/node 25.6.0；consumer 本地打包其声明依赖图（当前 undici-types 7.19.2），不读 runtime NODE_PATH。typed-consumer 以 React/DOM/Node ambient types 验证，不能称为纯 DOM ambient 验证；两个 SDK README 已说明消费者的开发类型依赖要求。
- strict=true / skipLibCheck=false 的真实 packed consumer 全图通过。移除 tarball 的 Radix collapsible 依赖（包含 manifest 与 bundled package）后 JS/CSS 仍可 bundle，但严格类型检查以 1 个 TS2307 失败，证明不会漏掉 declaration-only dependency。
- frozen/offline install、agent-react build、三个 public API reports、Web build、dist/first-screen gates 通过；Web dist 仍 35.1 MB，embed hash 仍 fe7b03b8。8 个 ESM JS 文件在 source-map chunk 文件名归一化后逐字一致，运行代码不变；本项 reasoning 文件的 Biome lint 通过。agent-react tgz 为 5.3 MB（原 3.1 MB），增加的是明确遗漏的声明依赖闭包；无版本升级或发布。

## current-main release tooling 与历史源码兼容

app-image-release 的构建和发布目录准备都会使用 current-main 的 `.release-tooling` 脚本，同时将 `BLADE_SOURCE_ROOT` 指向实际发布的旧 ref。严格声明打包能力属于源码版本：仅当该源码自身有 `scripts/check-sdk-pack.mjs` 时启用；工具目录的 checker 不算。历史源码缺少 gate 时，沿用 R20 前完全相同的依赖 stripping/collector 路径，并明确输出 legacy declaration-validation-not-supported warning，不声称通过严格类型图验收。没有新增 env optout、private UI vendoring 或版本升级。

`node --test scripts/prepare-sdk-publish.test.mjs`：2 个 focused regressions 通过（2.35s）。现代 tooling 配旧 source fixture 的 private UI dev-only declaration 可继续准备，依赖保持旧 stripping 结果、原 declaration 不变且不携带 private UI；现代 source-owned gate 下声明依赖继续保留，未声明 private type mutation 仍明确失败。脚本语法及 diff whitespace 检查通过。
