# MBP 恢复与当前代码验证（2026-10-04）

本次在独立 worktree 从精确 commit `f16e400b66c986aaa8e2049bf5d819ae064709f2`（tree `fa22a70c939a6a9da45d5dbec0a743bd27c278df`）恢复，保留原仓库未跟踪文件。远端 `refactor/maintainability-20` 的 `dc4f78f969fc6d48655fc8d057fe1363fb6101a4` 是该基线的祖先，交付使用普通推送。

用户提供的恢复归档为 1103517 bytes，SHA256 `34dc35ed262830ddc31722bcb6314b36f1751d48d8e2f17023ed8859758a1d30`。182 个文件的 Git blob SHA、size、mode 与 4 个删除项全部校验后应用。新实现的 5 个文件重新验证；`integration-validation.md` 是先前云端记录，不代表本次 head 的测试或 CI。

## 本次新验证

| 检查 | 结果 |
| --- | --- |
| R02 `input-history.test.tsx` / `HomeInput.send.test.tsx` | 12 / 5 passed；原断言保留 |
| 完整 `pnpm test` | client 639 passed / 2 skipped；react 823 / 21；vue 6；app-preview 17；Web 1055；合计 2540 passed / 23 skipped |
| workspace `pnpm typecheck` / `pnpm api:check` | 全部通过，包含扩展类型检查与三个 SDK 公共面 |
| workspace `pnpm build` | 全部通过，包含扩展及 Web production build |
| `pnpm dist:check` | 35.1 MB / 40 MB；首屏依赖门禁通过 |
| `pnpm sdk:pack:check` | 跨 revision 回归及实际 tarball JS、完整声明图、CSS 通过；strict=true、skipLibCheck=false |
| `pnpm lint` / `pnpm lint:compat` | 通过；Biome 12 warnings；兼容检查有 browsers 数据过旧提示 |
| `gen:types:check` | 通过，无生成类型漂移 |
| `tests/test_cluster_nginx_config.py` | 58 passed / 17 skipped；29 项共享矩阵、13 项 mutation 保留 |
| 本次修改的全部 Python 测试文件（排除 helper/conftest，默认 selection） | 1550 passed / 87 skipped；`-n 4 --dist loadfile --timeout=30` |
| scheduler、worker roles、资源/plugin MCP/board/port IO、Context 所有权补充回归 | 87 passed / 8 skipped；包含事件循环 heartbeat 与线程所有权断言 |
| 默认路径解析串行补跑 | 1 passed |
| 真实 Go Context、turns 与 skill upload→Go→SDK 串行 process 对拍 | 3 passed |
| `ba/go test ./...` | 全部通过（本机 Go 缓存可复用），未替换依赖或修改 go.mod |
| Ruff：core/host/server/tests/scripts | 通过；对整个根目录运行的额外检查发现未改动 builtin 资源脚本有 23 个既有 lint 错误，未扩展本 PR 范围 |
| `uv run pyright core/src/ server/src/` | 0 errors / 0 warnings |
| 仓库 pre-commit native 编译门禁 | 557 modules（core 14、host 322、server 221）编译通过；同时再次通过 staged Ruff 与完整 workspace typecheck |
| 测试时长与分片检查 | 7953 tests，6 片 `[1326,1325,1326,1325,1325,1325]`，另 1 serial；通过 |

所有前端安装与子进程使用锁定 pnpm 10.33.0；未提交自动 allowBuilds 或升级锁文件。首次跨语言 process 测试因全局 pnpm 12.6.0 版本不符失败，改用任务专用 10.33 wrapper 后两项重跑通过。Go 首次执行因 sandbox 禁止测试端口失败，获准以同一命令重跑通过；未修改测试或绕过业务权限。

## 本机发现的修复

严格 SDK 检查原先用非规范化的 `tmpdir()` 路径比较 `realpath`。macOS 的 `/var`→`/private/var` 软链使正常的隔离消费者误报逃逸。创建消费者目录后立即 `realpathSync`，统一目录身份；保留全部 JS/CSS/声明图隔离断言与 strict 类型检查。修复后实际 tarball 消费者通过。

## 交付与未覆盖

首次 PR head `65c58cd3972d428d60c9bcf9834e0d07d80f2fe1` 的 Codex review 已 Completed，未产生 review 评论。`validate-ba` 的 Go 1.24 `go vet` 检出恢复测试复制含 `atomic.Bool` 的 `Engine`。测试改成显式构造新的 Engine，仅复用 fixture 依赖，不复制运行状态；旧暂停 child、显式空快照和 Context 来源断言保留。相关暂停/Context 测试（`-count=1`）及完整 `go vet ./...` 本机通过；新 head 的 CI/review 继续独立验收。

PR 当前 head 的线上 CI 和 Codex review 另行验收，不以本地结果代替。未重跑全部 Python 用例、全仓 native smoke、真实浏览器 MV3 操作或真实 PostgreSQL 并发；本机仅运行与本次改动相关的必要回归。

R17 对应 #3257 保持 Related：配套 `blade-hq/blade-service-deployer` PR #138 仍 OPEN。本次不宣称生产升级/回退成功，不合并 main，不部署。
