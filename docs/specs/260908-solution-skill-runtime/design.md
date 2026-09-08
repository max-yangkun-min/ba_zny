# Solution 技能写操作迁移到会话 runtime

Related to #2427，工作包 F；Related to #2424。

## 问题与范围

导入、撤销导入、删除技能三个入口分别扫描所有 `blade-` 容器，按 mount 找容器，
再直接 `subprocess docker exec`。持久沙盒共享用户 Home 后，mount 不一定等于 session
workspace；且命令未指定工作目录，可能在容器默认目录执行相对路径。
三者绕过了现有 runtime 的常驻 sandbox daemon 优先执行与失败不重放语义。

本次是 Linux sandbox 已有能力的迁移，不新增 native/remote daemon 文件传输。
后者的服务端 workspace 只是身份目录，不能把服务端 `.tmp_skills` 当作远程文件。
三个入口统一在鉴权后返回 422，避免下载、误操作本地目录或形成不一致的支持范围。
它们以前依赖找到 Docker 容器，也没有成功支持这两类会话。

## 设计

- owner 校验先于 runtime 识别、下载和命令执行；请求与返回字段保持不变。
- 使用 `workspace_display_path()` 的权威 runtime 工作目录，服务端 staging 使用
  `get_session_sandbox()` 对应的权威宿主目录；不推断 mount 或容器名称。
- 三个写操作统一调用 `runtime_for_session().run_command()`，明确传入 cwd 和超时。
  Docker provider 的容器用户仍为 `0:0`，沿现有通道写入 root-owned 目录；不在宿主提权。
- registry 下载、PAT 读取、文件规范化和 runtime 初始化移到线程，async 路由等待命令。
- cancel/delete 共用删除操作与目录名验证；目录不存在时 cancel 返回 deleted=false，
  delete 返回 404。导入保留 display_name 清理、替换及 `.skill_id` 写入，拒绝 `.`/`..`。
- 执行失败保留 500；delete 超时保留 504，import/cancel 超时保留 500。
  runtime 返回合并输出作为诊断。不增加重试；daemon 接受命令后失败不回退重放。

## 覆盖与验收

调用方为 SolutionResourceView 的导入确认/撤销与多个技能删除入口，共用这三个 HTTP API；
不涉及聊天流式或历史事件、SDK schema、Solution manifest。

新增离线回归通过真实本地 shell，在带空格的权威项目目录执行导入、删除、重复删除及撤销，
验证文件结果和返回语义；同时验证所有权、非 sandbox 拒绝、路径穿越与失败不重放。
复用 Docker async exec 和 sandbox daemon client 测试覆盖底层 transport/cancel 行为。
真实 shell 用例标记 process，临时目录由 tmp_path 隔离，不依赖固定端口或网络。

## 非目标与限制

不改 #2426/#2428/#2430；不迁移其余工作包；不新增二进制上传或远程资产同步。
不改变已有导入替换的事务/并发语义，也不声称完整解决符号链接、并发编辑或故障中断的原子性。
不访问生产，不声称已量化 app-cli 洪峰或全局 Docker 调用量下降；#2427 仍保留为父项。


## 登录 shell 的工作目录边界

常驻 daemon 通过 shell `-lc` 执行命令，先设置进程 cwd，再读取登录配置；配置中的 `cd`
仍可覆盖 cwd。平台写操作因此放入固定 `/bin/sh -c` 子 shell，避免登录配置的函数/alias 改写内部命令，
并在正文开头重新 `command cd -- <权威目录>`，失败立即退出，
保证后续相对路径不会落入另一个项目。通用用户命令的 shell 语义保持不变。
每次平台命令附加独立完成标记，只有零退出且输出包含尾部标记才承认成功；登录配置提前
`exit 0`、超时或截断均不能被误判成功。标记从正常返回输出剥离，不进入 API 返回字段。
离线真实 shell 回归覆盖执行前 cd 到另一个项目和提前 exit 0，验证其他项目的同名技能保留。

平台脚本通过 `exec /bin/sh -c` 替换外层登录 shell，避免其 EXIT trap 在完成标记后
追加输出，将已完成的写操作误报为失败。真实 shell 回归覆盖此场景，并验证导入/删除/撤销结果。
