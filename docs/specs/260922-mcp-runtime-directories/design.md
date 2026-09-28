# 设计

目录分为宿主读取路径、运行环境包路径、当前业务 Workspace。包目录不会随 Folder 移动，Workspace 会改变；不得把两者通过相对路径关系绑定。

Skill 清单由共享解析器一次读取、校验。Hub 用 LocalExecutionRuntime 的路径映射生成包路径；本地提示词使用已有 host/display 根映射。容器来源的全局目录使用 source_dir 读清单、md_path 提供运行路径。Hub 返回的 SKILL.md 同样走 runtime 映射。

stdio descriptor 保存包目录和清单，而不是提前展开的 Workspace。启动命令使用沙盒 Python 的短 launcher，在每次启动时从运行时注入的 SESSION_DIR 读取权威 Workspace，单次替换模板后 exec server；不会执行模板中的 shell 内容，也不新增 REST 回调。后台、流式和普通命令都在 LocalExecutionRuntime 注入此变量，仅限沙盒，不改 daemon。复用现有 SESSION_DIR 名称，不增加部署配置。既有后台进程保留启动时的快照。

Skill 支持 SKILL_DIR、SESSION_DIR；SESSION_DIR 代表当前业务 Workspace。未知目录模板、cwd、未知 transport 明确拒绝。Plugin 保持官方清单结构，仅在自由字符串 args/env 中增加 WORKSPACE_DIR，并注入同名进程变量；cwd 仍限包和插件数据目录。

上传文件新增 encoding（utf-8/base64）与 executable 布尔值。只恢复执行位，不接受 setuid 等特殊 mode。CLI 按内容选择编码并读取执行位；Python/TypeScript SDK 同步字段。解码在 staging 内完成，任何失败不发布。daemon 上传保持既有文本契约，新增二进制/执行位请求明确拒绝，避免未讨论的兼容扩张。

MCP2CLI 配置仍按 session 隔离，本轮不搬迁已有存储目录；Folder 移动不会影响 alias 存储位置。新生成 alias 每次读取当前 SESSION_DIR；不为历史 baked 配置增加自动迁移分支。

Python 热路径：Hub 的磁盘读取/依赖 hash 进入线程；执行时只合并环境映射，目录展开发生在沙盒，不增加后端串行 HTTP 调用。配置校验与生成共用解析结果，避免重复读取。验证记录解析耗时、普通/流式/后台注入测试与真实 stdio 启动。

验收覆盖二进制往返、755 ZIP、runtime 树外 Workspace、中文空格、Folder 连续移动、同组两个会话、Plugin 工作目录注入、全局目录提示词。真实沙盒验收与受控进程测试分别记录，不能互相替代。

## 验证记录

- 2026-09-22：相关 Python 回归 180 passed；显式排除 4 项后台任务旧契约测试，未修改基线 detached worktree 复跑亦全部同错，已记录 #2951。
- Go CLI Skill/上传用例通过；TypeScript SDK typecheck、11 项 declarative-session 测试通过；生成 socket types 无 diff。
- 离线真实沙盒：本机现有 `blade-sandbox:v0.0.26`（arm64、MCP SDK 1.28.1），加载仓库自带 `mcp2cli 3.7.0+blade.2` wheel，无网络安装依赖。编译 ELF 启动器，打入 755 ZIP，再用本分支 `extract_skill_zip` 解包；调用真实 FastMCP server。
- 同一个 alias 只 bake 一次，默认→中文 Group A→Group B→默认，四次工具调用均成功。返回 argv、环境输出目录及写出的 proof.json 均匹配当前 Workspace，包目录保持相同。该实验验证真实 stdio/ZIP/alias 链路，Folder UI/路由与普通/流式/后台 runtime 注入另由针对性测试覆盖。
- 配置解析含本地文件读的 1000 次微基准：平均 0.013ms，p95 0.014ms；Hub 已在线程执行解析与依赖文件 hash。目录绑定增加的是沙盒 Python exec 启动，不增加 Host 请求或网络往返。这不是整机吞吐基准。
- 本次未对生产环境部署；不宣称已验收线上历史 baked 配置自动迁移或长驻 MCP 进程跨移动重启。

- 另以真实 Plugin launcher 验证中文 Folder A→Folder B：WORKSPACE_DIR、argv 和输出位置更新，PLUGIN_ROOT 保持会话插件目录。全局 Skill 清单读取由 ContextAssembler._load_one 的 to_thread 执行。上传入口复用同一运行时绑定，避免重复同步查询。
