# 会话 MCP 服务与 daemon 资源准备

关联 #2275，依赖 #2272 会话选择和 #2274 配置解析。会话数据库保存选择；本服务只保存已准备的能力，不把文件存在解释为激活，也不因取消选择删文件。

## 调用与恢复

- Engine 持有 PluginMCPRuntime，按 session_id 解析同一个实际 execution runtime 的 command_runner/file_system；不从 Host 环境补 MCP 密钥、不传入平台 Bearer。
- 选择先提交会话数据库；仅在 active=true 时由 #2272 的 `prepare_session` 解析权威 HOME，随后才读取 Store、查询 BH 或物化 MCP。包安装和 daemon `activated` 通知成功后、插件状态写为 valid 前调用 MCP 准备；MCP server 错误保留在独立 descriptor 状态，不撤销选择或屏蔽同插件 Skill。
- 首次准备按 session/plugin/server 的稳定摘要生成 alias，脚本放实际会话运行目录的 mcp/；不使用 mcp2cli bake 或共享 baked.json。
- 自动 list 由固定 mcp2cli 执行，完整保留 name（CLI 名）、toolName（MCP 原 id）、inputSchema、annotations 和 UI meta。提示词精简由 #2276 单独处理，不裁剪留档数据。
- server-owned `<workspace>/.resource-meta/<session>/plugin-mcp/` 下保存非秘密 descriptor、工具列表和故障状态，绝不挂载到 sandbox。写入复用 SessionIndex.run_plugin_mutation 的会话存在性与删除互斥守卫，并在线程中执行短原子写入。Host 重启仅恢复记录，不执行 list、资源读取或工具调用；历史卡片根据原 alias 调用，不检查当前插件选择。
- read_resource 与 call_tool 经同一会话 runner 执行；后端工具参数通过私有临时文件交给 wrapper，再作为 UTF-8 stdin JSON 交给 mcp2cli，避开 Windows argv 上限与 PowerShell 文本管道。入口 --call 使用原 toolName，wrapper 映射 CLI 名并在实际调用前校验原名称。跨会话 alias 不可解析。
- wrapper 本地客户端能力检查限 5 秒、实际 MCP 调用限 60 秒，runner 90 秒兜底；stdout 在读取源端限 4 MiB、stderr 限 128 KiB，两个 pipe 并发 drain，超限立即清理进程组。取消继续向上抛，发现状态保留“已取消，可重试”。发现失败不暴露原异常/CLI stderr，不阻断同插件其他 server。

## daemon 准备

首次激活含 stdio 的插件时，将整个插件包按需准备到 daemon 的 `<home>/.blade/runtime/<sid>/plugins/<plugin>`。文件经 daemon RPC 上传到独立临时目录，累计最多 500 条目、200 MiB；全部上传后由会话 runner 从文件执行平台生成的发布程序，以 hardlink 原子发布每个完整文件；目标文件已存在则保留，不覆盖用户修改。只给新文件恢复普通权限位，去掉 setuid/setgid。全部完成后写入会话准备标记，重复激活不再次上传；空目录保留，失败只清理临时上传目录，不删除目标插件目录；重试可补尚未发布的文件。

## 验证

- 假 runtime 验证完整元数据恢复不重放、原 toolName 映射、跨会话拒绝、单 server 失败隔离、凭据异常不进入状态、取消后可重试。
- daemon 发布测试执行平台生成的发布程序，验证二进制/可执行权限、去除特殊权限位、保留已有文件和空目录、重试不覆盖。
- Engine 回归确认 descriptor 写入 server-owned resource metadata，不会落入 sandbox runtime 目录；删除旧根 `mcp.json` 到合成 Skill 的投影解析，根 descriptor 只由本服务消费。
- 不为常量/schema 增加镜像式测试；真实 mcp2cli stdin、认证、超时与取消由 wrapper 的受控进程测试验证。

## 平台命令

POSIX 使用 python3 与 shell token quoting；Windows daemon 使用 python 与 PowerShell 单引号规则，支持反斜线和 C:/ 形式的原生路径。较大的平台准备脚本通过文件执行，短原子发布命令通过 ASCII 编码传入 Python，避免 PowerShell 原生命令参数处理丢失内嵌引号。Windows wrapper 建立独立进程组，先 CTRL_BREAK_EVENT 请求 SDK 清理，再 taskkill /T /F 兜底；POSIX 保留进程组 SIGINT 后强制清理。

已验证命令构造与 UTF-8 参数传递，当前没有真实 Windows 宿主的端到端运行证据，不能把 POSIX 受控进程结果当作 Windows 实测。

## 有界结果通道

自动 list、后台工具调用和资源读取将已脱敏 JSON 写入一次性结果文件，上限 4 MiB；Host 通过会话 file_system 的 read_file_bytes(max_bytes=...) 读取，完成或取消后清理输入/结果文件。普通命令 stdout 的 100 KiB 上限保持不变。Local/daemon 在文件读取源头限量；Docker archive fallback 同时限制 archive 传输量与文件 member 大小，不使用“先 stat 再无限 read”的假上限。该通道原样保留 mcp2cliCall receipt，供 Host 在展示前处理。

client 缺少 receipt/wire-name guard 能力时明确报告运行环境需要更新，不把它误报为密钥错误，不自动联网安装；daemon 离线制品准备和 closing/generation 验收由 #2283/#2280 衔接。
