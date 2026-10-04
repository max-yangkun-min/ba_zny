# 20 项重构集中验证记录

基线：`5b68dc4a90c374af28b086e1271f3b572b9dfa92`。对应 BIG #3240、子项 #3241–#3260。此记录描述本地集成验证，不代表 PR CI、线上审核、发布或生产部署已完成。

## 已通过的检查

- Python native：557 个模块编译完成（core 14、host 322、server 221），使用 GCC；仅编译环境参数调整，不修改产品构建配置。
- Go：`ba/go test ./...` 全部通过；最后 R11 partial-provider-error 身份补充后，loop partial/malformed/MCP 回归再次通过。私有 OAuth SDK 使用精确 v0.4.22 的已验证源码，仅在外置测试 workfile 中替换，不提交 go.mod 或 workfile 改动。
- 前端单元：agent-client 639 passed / 2 skipped；agent-react 824 passed / 21 skipped；Vue 6、app-preview 17、Web 1055 passed，合计 2541 passed / 23 skipped。
- 最终代码 frozen/offline 安装、完整 workspace typecheck、三个 SDK API reports 通过。
- 最终 Web production build、dist / first-screen 门禁通过；dist 35.1 MB，上限 40 MB；生成类型无漂移。
- 严格实际 tarball 消费者通过：JS、完整声明图、CSS 不使用 workspace 源码兜底；`strict=true`、`skipLibCheck=false`。R20 的依赖缺失 mutation 见其专项记录。
- Extension 最终 build / typecheck / 明确 unit gate 通过：25 个 Node 测试文件，共 34 项，再加 1 项实际 SDK contract 测试；不把这些计作真实浏览器集成测试。
- Ruff、core/server Pyright 通过。Biome / 浏览器兼容 ESLint 通过，Biome 仍有 11 条 warning，不报告为零 warning。
- 测试时长文件检查通过；collection / shard 检查：7953 项，6 片 `[1326,1325,1326,1325,1326,1325]`，另 1 项串行检查。
- 默认路径解析串行测试在并行回归结束后重新独立执行，1 passed。

## Python 全量与环境边界

初次全量发现 43 项失败，分别来自缺失预构建 blade CLI、退役接口的旧测试 fixture、三个虚拟路径触发真实 xattr 的夹具，以及 Unix socket 环境限制。CLI 已构建；旧 fixture 已按真实新边界修复；虚拟路径使用显式启用的临时磁盘映射，保留真实 set_file_tags 和原断言，不改产品行为。

修复后全量结果：7433 passed、511 skipped、1 failed。唯一失败是既有 auth profile-cache 的 0.5 秒 provisioning 预算在并发编译负载下超时；其完整测试文件立即重跑 10 passed，未延长生产预算或添加状态。相关既有 flakiness 由 #3181 跟踪，不能把第一次全量记为全绿。

7 项 Unix socket 用例在该云端环境创建 AF_UNIX/SOCK_STREAM 时即报 EPERM，经与基线对照属于执行环境限制。本地最终全量显式排除这 7 项；仓库默认测试、CI selection 与 markers 保持原样。真实浏览器 MV3 交互未在该环境完成。真实 PostgreSQL 并发未执行；已有相关测试的 skip 如实保留，SQLite 多进程竞争回归已执行。

追加串行 process 检查：26 项（运行环境加密及 CLI MCP 入口）通过；两个真实 Go history/turns 对拍通过；真实 Skill upload→Go endpoint→SDK reducer 对拍通过。首次运行的私有 Go SDK 下载和只读包缓存失败已通过外置精确 SDK modfile 与可写缓存修正，不修改产品依赖。

## 交付边界

- R09 旧暂停 child 由真实 legacy loop_spec 恢复回归覆盖，无需“升级前强制终止”的额外产品限制；显式空快照仍保持为空。
- R11 原生 MCP 目录身份覆盖 root/child 及 partial-error 配对；CLI-only MCP Apps 的历史入口验证仍隔离保留，不宣称全仓 shell parser 清零。
- R17 配套部署仓库 PR #138 的内部回调配置提交 `df9c53a72a3c64fbad1984d56f99f7b8579db7f8`，Docker Compose 8 项验证通过。此项不是生产升级/回退验证，不把配置解析当部署成功。
- R20 严格声明图暴露并修复真实的打包类型依赖缺失；ESM 运行内容在 source-map chunk 文件名归一化后不变，tarball 从 3.1 MB 增至 5.3 MB，无依赖版本升级。
- 所有发布、实际部署、PR 当前 head 的 CI 与线上 review 仍按各自独立流程验收。

最终 R20 review 补充：current-main release tooling 对历史源码的严格类型声明兼容分支已按源码自有 packed checker 能力识别，历史源沿原 stripping 路径并明确 warning；现代源码仍严格拒绝未声明依赖。两个跨 revision 回归通过。CI 的现有 Web dist 门禁与 local_check 共用 sdk:pack:check（先执行兼容回归，再验证实际 tarball）。

发布前检查同时清空 `.env.example` 中既有 API/追踪/会话/数据库凭据示例，避免继续分发凭据形状值；仅编辑示例，不生成、轮换或修改任何实际部署凭据。会话 secret 留空沿用现有配置回退逻辑，非新增默认值。
