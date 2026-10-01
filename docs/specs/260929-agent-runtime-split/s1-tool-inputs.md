# S1 工具输入契约

Bash 与 BgBash 共用输入准备：验证后台操作符、复制环境、规划模式只读命令、按会话 cwd 解析相对 cwd，再执行既有模型路径修复。没有引入 Python 执行依赖或新的工具状态机。

- 规划模式仍只允许 `blade kb search`，拒绝自定义环境、连接覆盖参数和旧规则中的 shell 操作符。按旧 shlex 引号/标点规则解析后，固定 `/usr/local/bin/blade` 并逐参数引用；不执行输入中的 shell 展开。环境只保留原有五项连接/代理字段。
- 前后台 cwd 都沿同一 runtime 路径解析，支持已有 sandbox、native Windows 和 `$HOME` 命名空间。不是增加路径访问白名单。
- 仅既有 `qwen3.5` 模型家族启用 CJK/Latin 多余空格修复。Read/Write/Edit/Ls/Grep 的路径和前后台命令内带 `/` 的引号路径都覆盖；执行环境中原始路径存在则保留真实空格。无法确认文件状态时返回既有环境错误，不猜测重写。
- 原始工具参数与持久历史不被修改；只有本次执行副本改变。其他模型、非路径字符串和未注册工具不受影响。
- Bash/BgBash 的 description 缺失或空白仍在执行前返回原必填提示；模型 schema 的 required 不代替执行校验。已有测试调用补齐有效 description，继续验证其原环境/cwd/结果行为。
- mkdir 空格目录限制沿用 Python 进程启动配置 `BLADE_ENFORCE_NO_SPACE_PATHS`，缺省启用，仅 `0/false/no/off`（忽略大小写，不去首尾空白）禁用。server 将已解析值冻结为 RunSpec 的 `enforce_no_space_paths`；runner 不重新读取环境，单次工具 env 也不能覆盖。缺字段的旧 RunSpec 沿用旧默认启用，显式 false 经保存/恢复仍保持关闭。
- mkdir 检查位于 Qwen 路径修复之后，复用有限 shell 词法；识别原有 mkdir 可执行名、分隔符与选项，不扩展为 shell 解释器或通用文件政策。23 个旧 Python 输出样例验证引号、转义、控制符、`-m`、`--`、Unicode 空白和解析失败边界。

验证包括旧 Python shlex 生成的 25 个词法样例、实际 POSIX shell 验证命令替换只作为字面参数、规划模式零执行拒绝、前后台 cwd/环境、全部文件工具、真实空格路径保护、输入不变性，以及 tools/execution 全包 race 与 vet。
