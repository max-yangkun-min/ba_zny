# 个人助手

本应用已迁入 BA monorepo 的 `apps/personal-agent`，后续开发在此进行。导入来源：[blade-hq/personal-agent](https://github.com/blade-hq/personal-agent/tree/2637ee4962e86720368cab934fbc4bd2c80381f9)，commit `2637ee4962e86720368cab934fbc4bd2c80381f9`（含 PA #5）；历史提交保留在源仓库，不做双向同步。迁移设计见 [spec](../../docs/specs/261012-personal-agent-monorepo/design.md)。

单用户会话的个人助手：前端 React + Vite + Tailwind，后端 TypeScript + Fastify + tRPC HTTP/SSE；仅后端通过 Blade Node SDK 接入 `https://agent.preview.bladeai.com.cn`。

## 本地运行

需要 Node 22.13+（部署使用 Node 24）。

```sh
# 从 BA 仓库根目录进入现有 workspace（pnpm 10.33.0）
cd web
pnpm --filter @agent/personal-agent... install --frozen-lockfile
pnpm --filter @agent/personal-agent dev
```

打开 http://localhost:5173，点击登录会跳转到 BA 的 SDK 授权页面。浏览器仅转交一次性授权码；后端换取凭据并加密保存在 data 中，应用登录态使用 HttpOnly cookie。

本地界面可以登录、查看和上传文件；**远端 BA 需要能访问 MCP 回调地址才能执行工具**。本地联调时在 `apps/personal-agent/config.local.json` 指定可达的 HTTPS `mcpUrl`，或直接使用预览部署。

```json
{
  "port": 3100,
  "publicUrl": "http://localhost:5173",
  "mcpUrl": "https://pa.preview.bladeai.com.cn",
  "dataDir": "./data"
}
```

MCP 回调必须对应同一实例的数据与凭据；不要把本地新建会话的 MCP 指向另一份预览数据库。推荐在预览服务器联调或把本地实例暴露为独立 HTTPS 地址。

## 已实现的约定

- 每位用户仅一个主会话，所有输入和引用回复都送给主智能体。
- 同一用户的主助手与任务共用持久化 BA 分组工作空间，不同用户独立。旧会话空闲后迁移，旧目录保留，后续输入提供共享目录及历史目录路径。
- 常规模式只显示用户消息、send_user_message 发布的消息与附件，不显示署名、任务来源或 BA 普通输出。
- Debug 只读展示已暴露的对话、工具调用、结果、任务状态与错误，并提供对应 BA 会话的直达链接。BA 主侧栏筛选 default 模板，自定义 Solution 会话不会出现在该列表。
- 主智能体拥有 delegate_task、append_task、stop_task、send_user_message；任务对话只有 send_user_message。
- 每个执行会话禁用 fork:Agent、workflow:run 和 AskUserQuestion；澄清也通过消息工具发布。
- 消息与附件发布独立于任务完成；消息不能编辑或撤回。用户没有停止任务接口。
- 任务失败只进入内部记录，不自动发布失败通知。正常 BA 终态作为 naive 任务状态，结束摘要作为内部回执返回主智能体。
- 工具效果与幂等回执在同一数据库事务提交，requestId 重试不重复发布或委派。
- 用户消息、文件快照、任务、待发送队列和 Debug 记录持久化；SSE 带游标恢复。
- HTML 附件在不具备同源权限的 iframe 中预览，支持内联脚本与常用 CDN 脚本（jsDelivr、Tailwind、unpkg），可缩放和翻页；禁止 API 网络请求、嵌套页面与表单提交。下载保留原文件。

## 委派交接

替换 `server/delegation.ts` 中的 `DelegationPort` 实现即可接同事的任务系统。接口是 owner 范围内的 delegate/get/append/stop；delegate/append 可携带应用附件 ID，执行前上传到该用户的共享工作空间，可直接转交共享目录中的文件路径。前端没有任务控制 API。

NaiveDelegation 为每个任务创建独立 BA 执行会话。追加指令复用该会话，完成或失败后可继续追加；停止是最终状态，取消待执行输入，禁止后续发布。`Engine` 承担执行、观察状态、恢复连接和投递主助手内部回执；正式实现替换时，需要一起移交这些职责。

SDK 在发送回执丢失时无法提供完全一致的发送结果。应用先查询 BA 历史与队列对账，无法确认的输入标记为 uncertain，不盲目重发，避免重复执行。BA 会话创建返回后即保存 ID；创建请求本身的回执丢失仍可能留下孤立会话，这是 naive 实现的边界。

## 部署

预览：`https://pa.preview.bladeai.com.cn`，机器 `ssh preview-app`（用户口述 previewapp，本地别名带连字符），旧单仓部署目录 `/opt/personal-agent`，端口 3100。

```sh
cd apps/personal-agent
cp deploy/config.preview.json config.local.json
mkdir -p data
# 容器 node 用户 uid=1000，需要可写的 data 目录
docker compose -f deploy/compose.yaml up -d --build
```

preview-router 的固定服务映射添加 `pa 3100`。`deploy/install-route.py` 仅补该映射且保存旧配置备份；变更后先 nginx -t，再 reload。TLS、请求头转发与 SSE 代理复用现有入口。

Compose 从 BA 仓库根目录构建 `apps/personal-agent/Dockerfile`，仅交付 PA 服务与同 checkout 的 SDK；BA 服务独立升级。手工构建：`docker build -f apps/personal-agent/Dockerfile -t personal-agent:local .`（仓库根目录）。

已有部署迁移到新 checkout 时，将原 `data/` 和 `config.local.json` 保留在新的 `apps/personal-agent/` 下，或调整 Compose 的 bind mount 指向原路径；不要在空数据目录启动后误以为记录丢失。本 PR 只迁移代码，没有执行线上数据搬迁或部署。

数据库使用单实例 SQLite WAL，无额外环境变量。扩展多实例前需迁移数据库并增加分布式执行租约。备份整个 data（数据库、文件、加密 key）；丢失 key 将无法恢复登录凭据。

```sh
# 在仓库 web/ 目录
pnpm --filter @agent/personal-agent... build
pnpm --filter @agent/personal-agent test
# 独立产物放在仓库外；先完成上面的 SDK/PA 构建
pnpm --filter @agent/personal-agent package:production /tmp/personal-agent-production
cd /tmp/personal-agent-production
node dist/server/index.js
```

测试覆盖用户回复路由、时间线隔离、工具幂等、权限、任务追加/停止、登录回调校验、文件交付与重启恢复。BA SDK 使用 `workspace:*` 直接连接 `web/packages/agent-client`，不再维护 vendor 压缩包。生产打包通过 pnpm deploy，并仅在独立产物内将 SDK exports 切换到已构建的 dist JavaScript。

## 预览环境联调记录

BA 会话使用自定义 Solution；主助手和执行会话的 Debug 均可跳转至 BA。2026-10-09 真实验证了正常登录、委派、执行会话直接发布消息/文本附件、完成后追加及工作空间文件回传。

预览 runner 的 Compose 原配置缺少 `/opt/box/files` 挂载，且镜像缺少 `/app/builtin/clis`。已在服务器为 runner-a / runner-b 补共享文件挂载，并从当前 BA 镜像提取对应 CLI 到 `/opt/box-deploy/data/runner-builtin-clis` 后只读挂载；另外补齐 Go runner 注入沙盒所需的 legacy_mcp_adapter.py（`/opt/box-deploy/data/runner-runtime`）。旧 Compose 保存了 `.pa-files.*.bak` / `.pa-cli.*.bak` / `.pa-runtime.*.bak` 备份；这是预览部署修复，后续升级 runner 时应由 blade-service-deployer 保留或内置这些资源。

## 重置助手

设置 → 重置助手 → 确认重置。清空当前账号在 PA 的消息、附件、任务、待发送输入和 Debug 记录，撤销旧会话的 MCP 权限并尝试取消待执行输入、停止旧会话，使用当前方案创建新的 BA 主会话。登录状态和其他用户数据不变；旧 BA 会话及历史目录仍由 BA 保留；同一用户的共享工作空间继续复用，重置不会删除其中的文件。若 BA 暂时不可用，清空仍然生效，页面会提示新会话创建失败，发送消息可重试连接。

## 共享工作空间联调（2026-10-12）

依赖 BA 支持普通自定义 Solution 加入分组（blade-hq/blade-agent#3484）。旧预览 v2612.0.0-beta.11 无此能力，不可直接部署本改动。预览验证使用基于该版本、替换本 PR 涉及的分组及会话校验模块的 `blade-agent:pa-workspace-b3620041f` 镜像；正式升级应使用包含该 PR 的 BA 版本。服务器原 Compose 保存在 `docker-compose.yaml.pa-workspace-00119a42d.bak`。

真实 SDK 验证主助手与 worker 新建到同一 `/root/Groups/<group_id>`，双向上传与读取文件成功；旧自定义 Solution 会话迁移成功，原目录文件仍可绝对路径读取，重复迁移保持幂等。隔离验证会话未配置 MCP，不会向用户时间线发布消息。

PA 预览部署已自动迁移 13 个可继续使用的已有会话，保留对应历史路径；已停止任务的会话不迁移。真实 MCP 来源的新会话创建成功。部署前保留 `personal-agent:before-workspace-20261012` 镜像、Compose 备份及 `data/before-workspace-20261012.sqlite` 数据库快照。

## 已有会话配置同步

依赖 BA #3481（提交 `913271b49cba9734738d90ed9aa6c9fd78ab8f39`）的沙盒配置 GET/PATCH 接口；部署 PA 前先升级 BA，当前的旧共享工作空间补丁镜像不包含此接口。

PA 维护 `pa-20261012-1` 发布标识，并将完整 solution 目录（含随方案技能）、角色、MCP 地址/凭据/工具白名单及运行设置计算为目标版本，不增加部署环境变量。新建与升级使用相同配置。未来主动回退到曾应用的配置时须修改代码中的发布标识，BA 会拒绝已被覆盖的旧版本 ID。

服务启动后主动检查所有已有主助手，空闲主助手也随发版升级。worker 新建时使用当前配置，运行中的旧 worker 保持本轮配置；追加指令复用原 BA 会话并在投递前同步。成功查询到同版本后本进程复用确认结果；重启重新查询 BA 的有效版本，不依赖本地成功标记。

升级带 `expected_revision`，忙碌、压缩和交接竞态由 BA 原子拒绝；PA 每 3 秒重新查询并重试，不停止当前轮。升级失败继续观察会话，新增业务输入保持 pending，不因升级重发消息或委派任务。提交成功但响应丢失时，下一次查询确认目标版本，避免再次提交。临时 solution asset 在请求结束后释放。

Debug 的 `configuration_applied` 记录确认版本，`configuration_error` 记录版本、失败阶段与 HTTP 状态；不保存可能带有 MCP 凭据的远端错误正文。配置同步不重建会话，不改 PA 时间线、任务关联和文件；BA 接口负责原子替换配置并保留 ID、历史、摘要及用户工作区。

本地回归覆盖并发/重复同步、重启、忙碌与 409 竞态、校验失败、升级回执丢失，以及 worker 追加失败后只投递一次；消息发布/委派继续由已有 MCP 幂等测试验证。真实 BA 升级后的模型上下文与工具授权由 BA #3481 验收；PA #5 未部署预览或对用户会话做升级。


## 独立镜像发布

PA 使用独立年月版本，Git tag 与部署镜像 tag 均为 `pa-vYYMM.MINOR.PATCH`，例如 `pa-v2610.0.0`，预发布可用 `pa-v2610.0.0-beta.0` / `pa-v2610.0.0-rc.0`。PA 和 BA 的版本与发布节奏各自独立。通过 GitHub Release（beta/rc 用 Pre-release）创建 tag，触发 `personal-agent-image-release.yml`，从固定 SHA 构建 PA 与 workspace SDK，发布 amd64/arm64：

- `ghcr.io/blade-hq/personal-agent:pa-v2610.0.0`
- `registry.cn-beijing.aliyuncs.com/bladeai/personal-agent:pa-v2610.0.0`

以上是标签示例，不代表已经发布。镜像内部 SDK 来自同一源码提交，PA 发布不发布 BA、runner 或 npm/PyPI SDK。OCI 标签记录 PA 版本和完整源码 SHA。创建 PA Release 使用 `--latest=false`，保留仓库 BA 的 Latest Release 标记；实际发版按根 `.claude/skills/release/SKILL.md` 确认准确 tag/source SHA。

日常分支验证在 Actions 手动运行同一 workflow，输入分支和 amd64/arm64/both（默认 amd64）；部署 tag 为 `dev-<分支 slug>-<短 SHA>`。正式 Release 固定双架构，不使用 latest 等浮动部署标签。两仓库使用现有 GitHub token / Aliyun registry secrets，不增加应用环境变量；ACR 需允许现有账号向 personal-agent 仓库推送。流水线不部署服务或迁移 data/config。
