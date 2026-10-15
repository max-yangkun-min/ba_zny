# 226 BSS 切换验收记录

日期：2026-10-15。以下实机证据来自 226 的连接器集成环境，不代表独立 fix 分支已重新部署。运行代码：`615a970bb`，前置修复 `a0faa80d2`。BA/runner 已部署为 226 本地派生镜像 `blade-agent:connector-runtime-615a970` / `blade-agent-runner:connector-runtime-615a970`，API 版本 `codex-connector-runtime-615a970`。未创建 release/tag，未将派生镜像推送 registry。

## 发现与修复

| 缺口 | 修复 | 验收 |
| --- | --- | --- |
| OS 升级后 BA 仍访问旧 BSS 面板地址，浏览器 502 | 统一 226 BA 的内部面板地址到 Docker 网桥；服务令牌仍经受保护 env 文件传递 | health/tabs 200，画面 WS 收到 9702 字节二进制帧，测试标签页对其他会话不可见 |
| 会话上传 Skill 成功但 BSS 文件缺失 | 成功事件前等待统一运行时发布；失败返回 503，可重传 | 当前上传接口与旧别名接线回归；226 上传后立即读取正文和参考文件 |
| Skill 编辑器 create/reset 测试会话只改 BA 目录 | AnyIO worker 回到所属事件循环等待统一发布 | 226 创建后读到初版，重置后读到更新版 |
| 资源对账回调仅发布 daemon | 资源变更复用同一运行时发布方法，保留 daemon 插件隔离 | 真实 app 回调与 BSS provider 的归档内容回归 |
| 私有平台桥沿用无开发 fallback 的生产 Go 路由，lazy background 查询 404 | 私有平台路由接入保留 Python worker；保持签名、用户凭据与会话 ACL，公网 fallback 不变 | Go 组合回归；真实聊天 background status/logs 均成功 |
| BSS login shell 覆盖请求 PATH，应用 CLI 安装后 command not found | Go/Python BSS 适配器经环境别名恢复请求 PATH，随即移除别名；无环境值进入参数 | 模拟 profile 重置的回归；真实聊天 CLI 及 Python provider 均输出 BSS_APP_CLI_OK |

## 实机链路

以下均使用专用测试会话或合成包，没有执行真实业务写入。

| 链路 | 结果 |
| --- | --- |
| 文件 | 中文/空格路径读写、重命名、复制、删除、嵌套 multipart 二进制上传、ZIP 内容比对、分享文件实际读取均通过 |
| Skill | Hub use/update、上传立即读取、编辑器创建与重置通过。原故障会话 `2026-1015-0557-mj0fodyw` 的 8 个包文件已恢复并逐字节核对 |
| 聊天工具 | `2026-1015-0656-d2d8mwbi` 实际执行 Write、Read、Edit、Grep、Bash、BgBash、lazy search/run；最终答复精确为 BSS_TOOLCHAIN_DONE，查询结果无 404 |
| 后台持久结果 | 公网 REST 读到 succeeded、exit 0 与 BSS_BG_DONE；BA/runner 更新后旧测试结果仍可恢复 |
| 应用 CLI | `2026-1015-0634-waadmqrd` 上传、固定 generation、Go Bash PATH、真实输出通过；Python provider 同样通过 |
| stdio MCP | 合成连接器发现、连接、目录检查、两会话实际调用、verify、断开和移除通过；最终部署后的两会话为 `2026-1015-0659-4kc8mcl1`、`2026-1015-0659-mgfqau8k` |
| BSS 执行 | 临时容器内 cwd/env、Start/Attach、超时后无延迟副作用、PTY 输入、信号结束子进程、复用与回收通过，默认用户容器未替换 |
| Go BSS 适配器 | 交叉编译现有 TestSandboxServiceLive，在 226 真实 RPC 验证读写/stat/list/分页文本/流式文件及命令输出 |
| 定时脚本 | 真实调度器触发，仅打印 BSS_SCHEDULED_SCRIPT_OK，退出 0、completed；结果通过带 run_id 的详情接口核对，测试任务随后删除并停用 |
| 应用开发端口 | `2026-1015-0701-cxlnbqdj` 申请 21010，BSS 动态代理到沙盒 HTTP 服务，226 对外地址返回测试内容；容器 ID 不变，停止测试服务后归还端口 |
| 隔离 | 当前凭据访问他人的目录、文件、浏览器均 403；错误 BSS 服务令牌被 UNAUTHENTICATED 拒绝 |

## 自动验证与交付状态

- 432 项相关 Python 回归通过，2 项跳过；补充的 212 项回归与前者有重叠，不相加计数。实际调用宿主 shell 的 PATH 回归标记为 process 并独立验证。
- Go execution/server/tools/sessionmcp 测试及相关 vet 通过；修改的 Python 模块原生编译检查与 Ruff 通过。
- 运行代码完整 CI 均成功：[a0faa80d2](https://github.com/blade-hq/blade-agent/actions/runs/38693059237)、[615a970bb](https://github.com/blade-hq/blade-agent/actions/runs/38695126866)。后续验收文档与测试 marker 提交不改变已部署生产代码。
- BA、runner healthy；BSS、OS、BH、默认用户沙盒的容器 ID/启动时间保持本轮部署前状态。SQLite quick_check 为 ok。
- 合成个人连接器、临时容器、测试浏览器标签、端口和定时任务已清理；专用会话保留验收证据。未删除用户重新生成的连接器。
- 脚本、结果 JSON、镜像构建文件及回退配置留存在 226 `/home/jige/connector-runtime-test/bss-audit-20261015/`。配置及容器快照含敏感信息，目录受保护，不放进 Git。
- 通用 BSS 修复从 #3494 拆出，独立基于 main `daaa92bd8`，承接已合并的 #3171，跟踪 #3635；不包含连接器功能。226 保持上述已验收镜像。本记录的旧 CI 链接属于拆分前集成分支，独立 fix 的验证另行记录；验收不等于 PR 已通过合并评审。分机部署、第三方站点由用户重新登录的全过程，以及清空个人数据的重置未执行。

验收脚本曾误用“包含完成标记”判断模型成功。已修正为最终回复精确匹配，并核对实际工具返回、日志、退出码和文件内容；模型报告“标记未达成”不能计为通过。后台第一次快速结果因此作废，上表使用修复后的严格复测结果。

## 独立 fix 分支验证

基线 main `daaa92bd8`，分支 `fix/bss-runtime-integration`。只移植上述通用运行时修复，连接器设计文档未带入；关联 #3635、#3452 与已合并的 #3171。

- `PATH="/opt/homebrew/bin:$PATH" uv run pytest -q -n 0 --run-process`：聚焦 SkillUseService、错误处理、BSS provider、上传/编辑器接线、session MCP 的 114 项回归通过。首次进程用例分别因本机旧 Go 与新 worktree 未安装前端依赖失败；使用 Go 1.26、按锁文件安装依赖后该用例单独通过，其余 113 项已经通过。
- `go test` / `go vet`：execution、server、runner/tools、host/sessionmcp 四包通过；修改 Python 文件 Ruff 通过。原生编译提交检查通过。
- 连接器分支以撤回提交移除六个通用 BSS 提交，撤回后 `git diff 4f97fe61f HEAD` 为空；没有改写已发布历史。独立 fix 先合入 main 后，连接器分支再跟进主线即可获得修复。
