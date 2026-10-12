# PA 同仓库迁移设计

## 来源与职责

一次性按 PA main `2637ee4962e86720368cab934fbc4bd2c80381f9` 导入 tracked 文件，保留原业务、solution、测试及媒体资源。源历史通过该 commit 与源仓库追溯，不建立双向同步；本 PR 合并后后续 PA 开发在 BA 进行，旧仓库归档是另一个管理动作。

PA 位于根目录 `apps/personal-agent`，注册到已有 `web/pnpm-workspace.yaml`，包名 `@agent/personal-agent`。不移动 BA workspace 根、不引入第二套锁；PA 原有 Socket.IO 安全覆盖迁到 workspace（socket.io-parser、engine.io-client、ws），其余已有 BA 锁定依赖与 peer 图保持原样；PA 后端仍用公开 BladeClient，产品 MCP/时间线/委派/SQLite 归 PA，SDK/会话/runner 归 BA。

```mermaid
flowchart LR
  UI[PA React UI] --> PA[PA Node 服务 / SQLite]
  PA --> SDK[同仓库 agent-client]
  SDK --> BA[BA 公开 API / runner]
  BA --> MCP[PA MCP 发布与委派]
```

## 构建与交付

开发通过 workspace 链接消费 SDK 源码，tsx 运行 Node 后端。定向构建先构建 agent-client，再构建 PA，保留原前端和后端产物形式。生产使用 pnpm 10 的 legacy deploy 生成独立目录，将部署副本中 agent-client 的 exports 切换到已有 publishConfig.exports，确保 Node 消费 dist JavaScript；不修改 SDK 的开发 manifest，也不保留手工 SDK 压缩包。

PA 自有多阶段 Dockerfile 从 BA 根目录为 context 构建，仅复制 workspace 元数据、SDK、PA 及安装钩子。相邻 Dockerfile.dockerignore 过滤数据、配置、依赖和缓存；独立 Compose 的 context 改为仓库根目录，运行工作目录继续是 /app，数据和 config 挂载保持 PA 目录相对位置。BA 镜像仍交付其现有服务，不纳入 PA 服务或数据。

新增 PA 定向 workflow，过滤 PA、agent-client、workspace/lock/root manifest 与自身 workflow。现有 BA web 验证保持；PA 应用改动不命中 BA Python/Go 路径。锁文件变化会自然触发现有 Web 门禁，不为逃避已有验证拆另一份锁。

## 覆盖面与验证

入口包括开发启动、构建、生产 Node 启动、Docker/Compose、CI 和 agent 文档；SDK 的源码与生产 exports 是两个消费入口，需要分别验证。迁移没有新的状态、数据库迁移或协议变更；原 reset/重启/幂等/权限逻辑和 26 项回归原样保留。

验证定向 frozen 安装、SDK/PA 构建、PA 测试；将生产包输出到仓库外并从该目录启动 health；构建独立镜像并验证 health；Compose config 校验路径。检查导入业务文件/媒体与源 commit 相同。仅构建改动不新写镜像实现的单元测试，以真实打包和启动验证运行边界。

不部署预览或生产，不改 Nginx 线上配置，不迁移现有 data，不归档源仓库。PA 仍连接当前配置指定的既有 BA 预览地址；同仓库不新增版本握手或强制一起发版。

## 已执行证据

- 导入核对：40 个业务/方案/媒体/测试文件与 PA 来源 commit 字节一致；仅 package、README、Docker/Compose 等集成文件改动，移除旧 npm lock/vendor。
- 定向 frozen 安装、agent-client/PA 构建及 PA 26 项测试通过。
- 开发 `pnpm --filter @agent/personal-agent dev` 启动前后端，Vite `/api/health` 代理返回 `{"ok":true}`。
- 独立生产包输出到仓库外，直接 import BladeClient 成功；运行 Node 后 `/api/health` 与首页返回 200。SDK manifest 修改仅发生在输出目录，源码 package.json 未修改。
- Compose config 确认 build context 为 BA 根，数据/config bind mounts 为 PA 目录中的原对应路径。
- 锁文件语义核对：除迁入的 Socket.IO 安全覆盖外，原有 importers/packages/snapshots 条目保持原样，避免顺带升级 React 等依赖。
- 最终 Docker 镜像构建成功，使用默认 node 用户启动，health 与首页返回 200；运行时 SDK entry 为 dist/index.js，BladeClient 加载成功。实际运行依赖为 engine.io-client 6.6.7、socket.io-parser 4.2.7、ws 8.22.0，保留原 PA 安全覆盖。
- BA PR #3495 已提交，线上 CI/review 结果在 PR 中跟进；未部署线上、未迁移数据、未归档源仓库。


## 独立发布补充设计

用户确定 BA / PA 独立版本、独立发布，PA 使用年月版本 `pa-vYYMM.M.N[-beta.N/-rc.N]`。新增 personal-agent-image-release workflow，Release 仅匹配 pa-v 前缀；dev 手动入口仅检出 refs/heads 下的普通分支。prepare 校验年月、三段主体和预发布状态后固定完整 SHA，各原生架构 runner 都检出此 SHA。Release 固定 amd64/arm64，开发默认 amd64、可选 arm64/both。每架构发布两仓库后才合并部署 manifest，所有标签确定，不发布浮动 latest。SDK 留在 PA 镜像内，不发布 SDK 包或 BA/runner。

扩展既有 v-tag-guard 支持 pa-v 年月规则与对应 Release 检查，保留 BA 原 regex；BA release prepare 已按 v 前缀隔离，进一步给 always 通知 job 加同样前缀，避免 PA Release 发送空 BA 发布通知。PA 创建 Release 使用 latest=false，避免占用仓库 BA Latest Release 标记。根/PA AGENTS 和 release Skill 都记录独立版本、源 SHA、产物与入口，PA README 给可操作的镜像地址示例。仅修改发布能力，不实际推镜像、发版或部署。

验证证据：actionlint 检查 PA release/验证 workflow、tag guard 与 BA release workflow 通过；直接执行 prepare 的实际 shell，验证 9 个合法/非法版本与预发布状态组合、正式双架构及开发 amd64/arm64/both 矩阵，输出均固定完整 source SHA；未添加持久化测试或触发发布。
