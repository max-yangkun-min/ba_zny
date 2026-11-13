# #4271 集成验证记录

2026-11-10，在 Windows 开发机和 dev16 验证。初次基线 `328ee103a`，交付前再次拉取并同步到 main `5b0486319`。分支为 `feat/issue-4271-agent-desktop`。

## 实际环境与部署

- dev16 PA 候选服务：`http://192.168.130.216:3101`，systemd `personal-agent-issue4271`。在 dev16 源码目录完成依赖安装、SDK 构建、PA 类型检查及生产构建，再部署到独立发布目录；`SOURCE.json` 记录基线。
- 候选目录 `/opt/personal-agent/releases/issue4271-328ee103a` 保留初建名称，实际代码已同步最新基线。数据 `/opt/personal-agent/issue4271-data`，原 PA 的 3100 端口及工作数据未切换。
- BA/runner 继续使用 dev16 已有 `ff16aabff` 镜像；本轮热更新共享 remote-computers Skill 的宿主文件和沙盒挂载副本，有独立备份，不把它说成整个 BA/runner 已升级。
- Windows 实测运行真实 PA Electron 主进程、preload、真实登录态及托管 daemon，使用独立测试 profile；工具取自构建出的安装包资源。未覆盖用户正在使用的已安装客户端。开发启动链路验证不能代替安装／覆盖升级验收。
- agent-desktop 1.0.2（协议输出 2.5），Windows x64；当前 WPS 12.1.0.29161。#4227 报告为 WPS 12.1.0.26381，本轮不冒充同版本复现，也不代替 Microsoft Office 验证。
- 本轮 PA 实际模型为已配置的 `upstream/deepseek-4.1-flash`，目录声明仅支持文本；与 #4227 本地报告中的模型不同。截图未作为该模型可读的输入。

## 已通过的检查

| 范围 | 实际结果 |
| --- | --- |
| BA desktop 类型检查与单元测试 | 6 个文件、41 项通过，含工具缺失时仍保留电脑连接、原 PATH 保留及断线重连 |
| PA desktop 类型检查与单元测试 | 6 个文件、36 项通过 |
| PA 桌面 HTTP／请求 ID 检查 | `tests/desktop.test.ts tests/request-id.test.ts`，7 项通过 |
| 前端工作区与构建 | 提交钩子执行完整 `pnpm -r typecheck` 通过；PA 在 Windows 和 dev16 的生产构建通过；改动的 Web 文件 Biome lint 通过 |
| Windows 原生窗口 | `test:window` 通过；PA `test:controls` 的退出、更新取消和本地响应检查通过 |
| Go 实际平台 | dev16 的 `go test ./internal/daemon ./internal/cmd` 分别通过；Windows `TestRemoteExec` 通过 |
| 中文路径回归 | `TestRefreshWindowsShellPathPreservesUnicode` 在无控制台 Windows 子进程复现修复前失败，修复后通过；不是仅在开发终端中自证 |
| Windows 打包 | BA、PA 的 NSIS 内部包构建通过，均包含 agent-desktop 和原许可证。固定上游归档 SHA-256 校验过，运行时不下载 |
| 真实命令路由 | dev16 → 已登录用户的 Windows 托管 daemon → `agent-desktop version/status` 通过；中文目录下能直接按命令名调用 |
| 停止、恢复与持久记录 | 对话“停下”实际进入 runner，第一轮 `ex_fd1411c7a3c8` 持久记录为 interrupted；下一条输入继续。第二轮平台停止同样产生 interrupted，非仅 stop ACK。PA 重启后，同一助理及记录恢复，后续输入可继续 |

构建时曾因 C 盘空间不足失败，随后将本轮临时目录切到 F 盘重跑；相关最终检查以上表为准。首次 Node 默认下载因网络超时失败，测试包使用另行下载并核对相同官方 SHA-256 的二进制构建。

## WPS 真实操作

PA 助理 `bd0eee09-5c48-4768-b5fb-4da9529b754f`，BA 会话 `2026-1110-0348-a3k6igfc`。由对话输入触发真实 runner 和 remote-computer 工具调用；桌面动作由模型调用 agent-desktop 执行。测试副本来自 #4227 原成果，原文件未修改；没有用脚本生成或修改 DOCX 来代替桌面操作，只读 ZIP/XML 用于核对。

首轮遇到中文 PATH 损坏、WPS 多进程启动歧义及焦点变化，未生成成果，不能计作通过。修复后在用户明确空出桌面输入的时段继续。保存对话框由 `wps.exe` 承载，主窗口为 `wpsoffice.exe`；只观察原进程曾被误判为没有弹窗，已把这个实测问题补入 Skill。

失败轮曾出现模型尝试 Win32 焦点脚本的行为，该轮不计入 agent-desktop 操作通过。最终验证前已明确限制桌面动作只走 agent-desktop，脚本只用于只读文件核对；不把绕过工具的操作作为工具能力证据。

实际保存文件 `桌面对话操作验收.docx`：10,433 字节，只读 XML 确认含标题和一段正文，表格数为 0。SHA-256 为 `c163fa2c8af7bad14203f6f289461d6fbaf8d24e39700060d3305208ebbaf506`。原计划的第二段及表格未完成，不能将工具返回“输入已送达”当作正文已经保存。

关闭、重开与最终回读通过：04:28:01 UTC 关闭测试文档，04:29:28 重开后读回全文，04:29:38 只读解析 DOCX，04:29:46 结果进入 PA 持久时间线。首次输入为 03:48:36 UTC，总计约 41 分 10 秒，包含编码修复、构建、停止、等待独占输入和服务重启，不能拿来与 #4227 的不同模型、WPS 版本做性能比较。具体请求、执行终态和工具检查见 [结构化证据](evidence.json)。

本轮仅证明“打开副本 → 新建 → 输入标题和一段正文 → 另存 → 关闭 → 重开 → 核对”的基本链路。原计划的多段正文、表格任务是部分完成，不能称为原完整文档场景通过。过程材料保存在开发机 `F:\实习\4271-集成验收材料`；录屏覆盖了部分操作阶段，未完整连续录到所有保存与重开步骤，以工具持久记录和实际文件交叉核验。原始录屏可能出现 WPS 最近文件列表，仅本地留存，不直接上传 PR。

## 未通过或未验证

- Windows daemon 全套测试包含依赖 POSIX 假程序及 symlink 权限的失败，未把该次全套运行记作通过；对应目录和命令测试在 dev16 Linux 实际通过，Windows 本轮新增回归及远程执行测试实际通过。
- PA 全套测试的既有 `configuration.test.ts`、`idle-compaction.test.ts` 替身与 `settleLedger` 的 `client.json` 调用不匹配，未通过。相关服务端实现与测试非本轮修改，不以局部检查代替全套通过。
- 当前 WPS 会返回 `APP_UNRESPONSIVE`，正文不完整暴露在 UIA 树中；遇到不确定送达后重新观察和核对，没有把第二段补写失败说成已成功。
- 尚未完成本轮集成链路中的文件拖拽、WPS 演示、复杂表格排版、安装覆盖升级验收。#4227 的既有结论保留，不能拼接成本轮端到端通过。
- 文件拖拽专项已在 06:01–06:09 UTC 单独复现，但作废：源文件 `拖动源\\桌面拖动验收.txt` 仍为 53 字节，SHA-256 `506626634e9613204453b021dbf80d11282da71c681258a4a936fdb713b53e8b`，目标目录和源目录内同名空目录均为 0 文件，`agent-desktop drag` 从未执行。模型观察到两个资源管理器窗口后，`focus-window` 两次返回 `ACTION_FAILED`，随后越界使用了 WScript/P/Invoke 聚焦脚本；该越界轮不计入能力证据，临时文件未用于移动文件。两个资源管理器窗口保持打开且内容未改动。
- 实时游戏和保持按键的限制沿用 #4227，本轮不宣称支持。

## 测试与回退入口

PA 测试包：`http://192.168.130.216:3101/api/desktop/updates/Personal-Agent-0.2.4-x64-Setup.exe`。最终 SHA-256 `f42208d02024b1f6deab2ae87536105669dbb5c04dfcd3c9d07e39f9e6276738`；下载路由返回 200，远端与本地产物哈希一致。测试时在客户端连接设置中选择候选 PA 地址；原客户端仍可使用原 3100 服务。

最终两个安装包从干净的实现提交 `74958e91e0bf17f9cf66fc72567c85d003870575` 重建，包含同步 main 后的 CLI 资源发布修复。内置 daemon 的 Go 构建信息记录该提交且 `vcs.modified=false`；两个包与本地编译产物的 daemon SHA-256 均为 `53f969fbec875a3d50f3065a2e12804a299425d152019f27fbf9e10c51b6f519`。BA 内部包 SHA-256 为 `a26a207fe3ca9571b249b1618b8b1b501f5cb98f1ee31c27b0ba6a52d294410a`。重建后 Windows 路径／远程执行／资源命令回归及 dev16 Linux 两目录测试再次通过；完整 WPS GUI 流程没有重复跑一遍。后续记录提交不改变上述实现。

暂停候选服务：`systemctl stop personal-agent-issue4271`。重启前状态及 key 成对保存在 `/opt/personal-agent/issue4271-backup/state-before-latest.*`；回退测试 PA 代码可恢复同目录 `server-before-latest.js`，不要把测试数据覆盖回原生产数据目录。

共享 Skill 的原宿主及挂载内容分别备份为 `/opt/personal-agent/issue4271-backup/remote-computers-host.md` 与 `remote-computers-mount.md`。需要完整撤销本轮 Skill 时，将前者恢复到 BA 容器 `/app/builtin/skills/remote-computers/SKILL.md`，后者恢复到 `/opt/box-deploy/workspace/.builtin-skills/remote-computers/SKILL.md`，再重载 BA；不要回滚其他 Skill 或删除用户工作区。

## 2026-11-11 续验与候选服务升级

正式评审状态继续保留。拉取 main 并合入 `a178f316d`，集成源码提交为 `8bc61c03c`，没有冲突；`App.tsx` 同时保留 main 的应用环境上下文接线和本 PR 的桌面工具状态。当天没有重新占用用户桌面执行 UI 动作，没有提交新的模型测试请求，也没有把昨日的部分完成项改记为通过。

同步后重新执行以下检查：

- 两个 desktop 包的 `test` 与 `typecheck` 通过：BA 41 项、PA 36 项，共 77 项。
- `pnpm --filter @agent/personal-agent exec tsx --test tests/desktop.test.ts tests/request-id.test.ts`：7 项通过。
- `pnpm -r typecheck`、`pnpm lint`、SDK 构建及 PA 生产构建通过；Web lint 有 20 条既有 warning，退出码为 0。
- Windows `go test ./internal/daemon -run 'TestRefreshWindowsShellPathPreservesUnicode|TestMergeEnvironment|TestRemoteExec|TestResource' -count=1` 通过；Windows CLI `go build` 通过。没有重新执行安装覆盖升级或完整桌面场景。

dev16 重新认证成功。最新共享 Skill 已同步至 BA 容器及沙盒挂载副本，SHA-256 均为 `529fedea618c59b9dc53d5b6f381afb4d673df6a95d13a81c139033a8f94cd57`。这次补充明确要求焦点确认失败时停止，禁止用脚本绕过；仅证明文件已同步，没有新增模型遵循率的实测结论。同步前的两个副本保存在 `/opt/personal-agent/issue4271-backup/followup-20261111/remote-computers-{host,mount}.md`。

候选 PA 在 dev16 从同一源码构建并用 `package:production` 生成独立发布目录。首次构建时，Git 依赖准备阶段使用了未固定的 pnpm 12，因 `ERR_PNPM_IGNORED_BUILDS` 失败；仅在本轮构建目录固定 pnpm 10.33.0 后重试成功，未修改系统全局包管理器或仓库依赖配置。构建日志 `/opt/personal-agent/issue4271-followup-build.log`、退出码文件 `issue4271-followup-build.exit`（0）。

先在在线备份形成的隔离数据库副本运行 `scripts/verify-data-upgrade.mjs`，验证 74 张原表的既有列、行数与内容摘要，以及 key、endpoint 共 2 个文件均保留。通过后仅停止 3101，完整备份其数据，再用 systemd 的 `20261111-source.conf` 切换 WorkingDirectory。当前候选目录为 `/opt/personal-agent/releases/issue4271-8bc61c03c`，取代上文 11 月 10 日的候选部署目录；`SOURCE.json` 标明源码和基线，端口、数据目录和登录态继续沿用。原 PA 3100 与 BA/runner 镜像未切换；Windows 安装包仍为上文 11 月 10 日实测产物，不声称已重新构建安装包。

02:00 UTC（北京时间 10:00）切换后核对：`/api/health` 和页面返回 200，未登录访问 `/api/desktop/computers` 及同源配对请求返回 401；SQLite `quick_check` 为 ok，74 张原表行数无减少，key 与 endpoint 的 SHA-256 不变。systemd 为 active，`NRestarts=0`。这些是部署与数据保留检查，不能替代更新后的真实 runner 到桌面场景验收。

本次部署证据和备份集中在 `/opt/personal-agent/issue4271-backup/followup-20261111/`：`upgrade-check.json`、`deployment.json`、`post-deployment-check.json`、`service-before.txt` 和 `data-before-switch/`。需要回退候选服务时，先停止 `personal-agent-issue4271`，移除本次新增的 `/etc/systemd/system/personal-agent-issue4271.service.d/20261111-source.conf`，执行 `systemctl daemon-reload` 后启动，WorkingDirectory 应恢复为旧候选目录。若还需恢复数据，先另存当前完整数据目录，再成对恢复本次 `data-before-switch/` 中的 SQLite、key 及附件；不得覆盖原 3100 数据。共享 Skill 可单独从本次两个备份恢复；旧版 Skill 只恢复本次修订前的内容，不撤销 11 月 10 日的集成。

线上 Codex review 的最新评论明确报告评审额度耗尽，尚未取得当前 head 的终审通过；逐条 review/comments 为空不能当作评审通过。PR 保持正式评审、未合并，WPS 第二段、表格、拖拽及其他未验证项继续保留。

## 2026-11-12 最新代码部署与最终边界

按要求重新拉取 `origin/main`，最新 main 为 `60525fd14`；集成分支合入后提交为 `976b03861729a40389530ff40420681b856a950f`，已推送到 PR 分支。dev16 在独立目录 `/opt/blade-debug/issue4271-976b0386` 完成 Linux BA、runner、CLI 构建、PA 依赖与生产构建，候选 PA 已切换到 `/opt/personal-agent/releases/issue4271-976b0386`，systemd `personal-agent-issue4271` 仍使用独立数据 `/opt/personal-agent/issue4271-data`，原 PA 3100 未触碰。

切换前后的 SQLite `quick_check` 均为 `ok`，79 张表的行数完全一致（用户 1、消息 18、任务 0 等），配对 key 的 SHA-256 保持一致。切换后 `http://192.168.130.216:3101/api/health` 与首页返回 200，未登录 `/api/desktop/computers` 返回 401，`/deployment.json` 返回 `source=976b03861729a40389530ff40420681b856a950f`。完整备份、旧 systemd drop-in、旧 compose 与更新前桌面更新目录保存在 `/opt/personal-agent/issue4271-backup/final-20261112-976b0386/`。

同一提交构建出的 BA/runner 镜像曾在切换前做兼容性启动检查；当前 dev16 共享 SQLite 仍停在 Alembic `c4a6d2f81b37`，新镜像要求 `7c2d8a1f4e90`，且旧基础镜像缺少 `lifecycle_pb2` 运行时产物。为避免影响共享 BA，已恢复 `blade-agent:dev16-ff16aabff` 与 `blade-runner:dev16-ff16aabff`，并保留新镜像和失败日志；没有对共享数据库强行迁移。PA 候选继续通过旧 BA/runner 提供既有会话链路，最新 `remote-computers` Skill 已同步到 BA 宿主和容器副本，两个副本 SHA-256 均为 `529fedea618c59b9dc53d5b6f381afb4d673df6a95d13a81c139033a8f94cd57`。

最新 PA Windows 安装包已从 `976b0386` 服务源码和当前工作树的 Windows PATH fallback 修复重建并上传候选更新目录：`Personal-Agent-0.2.4-x64-Setup.exe` 下载返回 200，大小 85,895,064 字节，SHA-256 为 `fd1ff738f661d259912c050962316a203e79bd0d159235bb49efce1279dca7d8`；内置 daemon SHA-256 为 `8737109a45710f139c840756a41dd78e91942fa3e71f5fe42c68b7d61850f620`，`latest.yml` 和 blockmap 同步核对通过。BA 安装包本地构建通过，SHA-256 为 `10d9b48a05898846477e26a62a4bc68809d26d24ccac5e51877a208c9382e1b4`。两包均包含 agent-desktop 1.0.2 Windows x64 二进制和 Apache 许可证，运行时不下载；该 PATH fallback 修复目前保留在本地工作树，按当前要求尚未推送。

本次部署没有把 BA 镜像兼容性问题改记为已解决，也没有把 WPS 未完成段落、表格、拖拽、演示、覆盖升级或实时游戏/保持按键限制改记为通过；这些边界仍按 #4227 交接报告保留。PA 候选服务与回退证据已完成，BA 镜像升级需要单独补齐数据库迁移和 sandbox proto 构建后再验证。

## 2026-11-12 当前 Windows 开发机复验

在本机重新检查最新打包产物和 agent-desktop：

- BA/PA 桌面单元测试分别为 41 项、36 项通过；两个桌面包 TypeScript 检查通过；Windows daemon 定向测试 `TestRefreshWindowsShellPathPreservesUnicode|TestMergeEnvironment|TestRemoteExec|TestResource` 通过。
- BA 原生窗口检查通过：`native-frame`、系统浏览器导航和登录返回均验证；PA `test:controls` 通过 `control-responsive`、`update-aborted`、`quit-cancel-verified`。
- 从 BA 安装包解包目录直接运行 `agent-desktop.exe version/status/list-windows` 成功，报告 1.0.2、Windows x64、accessibility granted，并识别当前 VS Code、Edge、Chrome 窗口。把 agent-desktop 目录临时加入当前进程 PATH 后，按命令名调用 `agent-desktop.exe version` 成功；没有修改系统 PATH。
- 用本机 Notepad 和隔离测试文件做 UIA 观察：`snapshot` 成功返回 91 个引用，`set-value` 返回 `delivered_verified` 且读回文本一致。保存快捷键返回 `delivered_unverified`，随后 headed 菜单操作因窗口焦点确认失败被工具拒绝；文件保持原内容，未把该轮写成保存成功，也没有使用 WScript、P/Invoke 或其他脚本绕过焦点限制。测试应用已关闭，测试文件和 F 盘临时状态目录已清理。

本机 C 盘当前无剩余空间，Electron 运行时出现 cache 创建错误；使用 F 盘状态目录后 agent-desktop 观察正常。该环境问题不改写为功能通过或失败，也未删除用户文件。
## 2026-11-12 本机 v1.2.0 回归

- `agent-desktop` 已从 1.0.2 更新到 1.2.0，安装包归档 SHA-256 为 `a4199f741a441cedd349bf56c5eba01783b1261258b498efeb7ec9945220c3e8`；脚本只在构建时下载并校验归档。
- Notepad：`set-value` 返回 `delivered_verified`；Ctrl+S 返回 `delivered_unverified`，但随后读取测试文件确认内容已落盘，保存场景通过。该结果符合 agent-desktop 的交付语义：未提供应用层后置证明时不会伪报 verified。
- 资源管理器拖拽：在两个并排窗口、重新快照、先聚焦源窗口后，v1.2.0 仍在实际鼠标动作开始前返回 `ACTION_FAILED`：`Target window did not become foreground before headed delivery`；源文件仍在、目标目录未产生副本。未使用脚本移动文件。
- 上游 Windows 修复 `95d33d62`（`IUIAutomation2::SetAutoSetFocus(false)`）已核对，但当前 v1.2.0 发布包不含该未合入修复；本机缺少 Visual C++ linker，暂未生成修复版二进制。因此拖拽焦点问题仍是未通过项。
