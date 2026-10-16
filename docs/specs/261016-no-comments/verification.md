# 清理与验证记录

对应 #3667。基线 `a485233f0`。分区独立审查后，主审复核公开契约、工具指令和语义等价性。

## 实际清理

| 分区 | 修改文件 | 删除量 | 保留与复核 |
| --- | ---: | --- | --- |
| Python | 700 | 8,668 个注释 token | docstring、字符串、模板、许可证、公开字段/参数契约、外部平台限制、工具指令 |
| JS/TS/JSX/Vue/CSS/HTML | 1,084 | 9,348 个注释 token，另删除 1 条无用变量抑制 | SDK 契约、类型 JSDoc、React/浏览器限制、构建标记、许可证 |
| Go、Shell、其它可执行源码 | 548 | 6,997 行注释，其中 Go 6,610 行 | 导出契约、cgo 前导代码、Go 编译指令、ShellCheck 例外、平台限制 |

合计 2,332 个代码文件。计数单位因语言不同，不能把 Go 注释行数与前端/Python token 直接相加。主要删除重复叙述实现、测试步骤说明、分段横幅、迁移经过和冗余内联说明。

前端应用代码调整是 `useMessagePin` 不再解构未使用的 `scrollToBottom`，同时删除其 `noUnusedVariables` 抑制。`UseMessagePinOptions` 和调用方参数不变，不新增兼容逻辑。

提交前对全部修改 Python 文件执行 lint 时，在资源调度 CLI 的 4 个脚本发现 5 条既有 E401/F401。删除 3 处未使用的标准库导入（sys、Path），拆开 2 处逗号合并的 import。语义比较仅对这 4 个命名文件先应用同样的 Ruff E401/F401 修复再比较；其余 Python 文件必须严格一致。

## 纠正与根因处置

- Python 首份审查遗漏公开字段契约，主审拒绝后重审 534 个候选位置，恢复 197 条契约注释，包括 HookEvent 允许值、HookResult 适用事件、REST 模型的单位/空值语义。
- 前端首份审查遗漏导出联合类型中的契约，主审拒绝后恢复 13 条注释，包括 SolutionDefinition 的路径基准。未修改 public-api.md 来掩盖漂移。
- 复核保留 `@blade-chat-anchors` CSS 标记，因为生成脚本会读取其内容；保留 JS 类型 JSDoc，因为它们参与类型检查。
- 删除未使用的局部解构绑定，直接解决无用变量告警，无需架构草案。
- `test_solution_name` 的两次复制是有意保护初始化前后的用户文件，未将其认定为缺陷或改写其生命周期。
- 没有新增约束编码建议，也没有接受后仍未处理的 MUST KILL；未新增测试、环境变量或注释禁止规则。

## 抑制指令审查

Python 清单包括 722 条抑制，另对生产目录 154 个候选块读取上下文。保留样式/导入顺序/重导出、故意非法测试输入、Socket.IO 缺失类型、SQLAlchemy 运行时字段、操作系统类型缺口、验证后的 Literal 收窄等例外。动态 SQL 使用已引用标识符与绑定参数；命令执行是受支持的显式能力；异常隔离和验签失败关闭并非无故吞错。未发现本次需修改的真实正确性缺陷。

前端审查 128 条抑制，删除上述 1 条，保留 127 条。Effect Event、稳定 ref 和明确 key 触发语义不能机械补依赖。HTML 高亮由 Shiki 生成，SDK 自定义高亮属于既有开发者契约，并非直接输出原始用户 HTML。

Go 保留 4 条 lint 指令，分别对应有副作用调用的幂等测试和 Darwin 原子重命名 syscall；Shell 保留 3 条分析器误报/样式例外。编译和类型指令不能作为普通注释批量删除。

## 验证结果

- Python 700 个修改文件的 AST（含全部 docstring）和有效 token 比较通过；4 个明确列出的导入清理按上述精确例外验证，其余 696 个文件与原基线严格一致。
- Go 521 个修改文件能解析，所有非注释 token（含自动分号）与基线一致。
- 前端 1,084 个文件的 TypeScript/PostCSS/HTML 结构比较通过，只允许上述精确局部绑定删除；501 个 JSX/TSX 文件的实际 ReactJSX 编译输出完全一致，单独验证渲染空白。
- 16 个 Shell 文件的非注释语法叶节点（含 heredoc）一致且 `bash -n` 通过；11 个其它文件验证仅删除枚举出的完整注释行；Swift 解析通过。
- `uv run --no-sync ruff check conftest.py core/src/ host/src/ server/src/ tests/ scripts/build_serif_subset.py scripts/check_test_shards.py scripts/compact_test_durations.py` 通过，使用锁定 Ruff 0.15.12。
- `pnpm typecheck` 全 workspace 通过；`pnpm api:check` 三个 SDK 通过。
- `pnpm lint` 零错误；11 条 warning 与基线一致。
- `bash scripts/check_native_extensions.sh` 通过，541 个模块编译成功。
- 全部修改 Python 文件的 Ruff 检查通过；`pnpm lint:compat` 零错误、1 条既有样式抑制 warning。
- `git diff --check` 通过。

未为纯注释清理运行全量功能测试；没有用类型检查冒充端到端验证。排除生成代码、第三方代码、数据 fixture、历史设计原型、文档正文与配置文件。本次不改业务策略、接口、数据、运行时行为或部署。
