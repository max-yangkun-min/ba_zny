# 私有 Go SDK 构建访问

## 目标与范围

blade-agent 的 Go 模块将消费私有仓库 blade-hq/blade-oauth/sdk/go。
GitHub Actions 的默认 GITHUB_TOKEN 不能读取另一私有仓库，因此必须同时打通
runner 上的 Go 命令和 Docker 多阶段构建中的 Git 下载。

本次只配置依赖下载通道；不修改 BA 鉴权实现、不升级 SDK、不发布 SDK 或应用镜像。
相关工作：blade-hq/blade-oauth#157、#158，blade-hq/blade-agent#2461、#2463。

## 凭据与权限

使用专用 Ed25519 deploy key：公钥登记在 blade-oauth，read_only=true；私钥保存为
blade-agent 的 Actions Secret `BLADE_OAUTH_READ_SSH_KEY`。不复用个人 gh 登录凭据，
不授权写入，也不授权其他仓库。现有组织/仓库没有可复用的 GitHub App 凭据，单一
仓库的只读消费使用 deploy key 即可；未来多仓库授权再考虑 GitHub App。

runner 通过固定 commit 的 ssh-agent action 装载密钥，action 的 post 步骤销毁 agent。
GOPRIVATE 只匹配 blade-oauth；Git 仅将该仓库的 HTTPS URL 改写为 SSH。服务器身份
通过仓库内的 `cicd/github-known-hosts` 校验，公钥取自 GitHub 官方 `/meta` API，
不在构建现场通过未经校验的 ssh-keyscan 建立信任。

所有使用 go.work 的 CI job 均配置该能力，避免 BA 增加私有依赖后其他工作区模块在
解析依赖图时失败。fork PR 不会获得此 Secret，凭据缺失明确失败，不改用
pull_request_target 或泄露密钥给外部贡献者。

Docker 的 ba-build 阶段安装 Git/SSH 并配置同一 URL 改写和主机公钥。密钥由
BuildKit secret `blade_oauth_ssh_key` 临时挂载，默认路径
`/run/secrets/blade_oauth_ssh_key`；不使用 ARG、ENV 或 COPY 传递私钥。
普通 Dockerfile 与 release Dockerfile 同时修改，release 的白名单包含主机公钥文件。
构建成功后在同一 RUN 执行 `go clean -modcache -cache`，防止私有源码、VCS 缓存
和编译缓存进入 `mode=max` 导出的中间层缓存。仅最终编译产物进入应用镜像；新增 GOPRIVATE/GIT_SSH_COMMAND 只存在于 Go 构建阶段。

本地构建通过 `--secret id=blade_oauth_ssh_key,src=/path/to/read-only-key` 提供密钥。
当前 BA 尚未引用 SDK，因此无私有依赖的构建不强制要求密钥；加入 SDK 后，缺少密钥
的全新下载会明确失败。已授权的私有模块缓存可继续使用。

## 验证与运维

- 查看 deploy key 元数据确认 read_only=true，查看 Actions Secret 名称确认已配置。
- 使用新 key、空模块缓存下载已发布的 Go SDK v0.4.18 并编译消费代码；不得借用本机
  个人 Git 凭据或已下载缓存证明成功。
- 通过 BuildKit secret 在临时容器构建中完成相同下载，检查密钥未进入镜像层。
- 配置用 actionlint / YAML 解析 / Docker 构建验证，不增加镜像静态字符串的单元测试。
- PR CI 验证真实 runner 上的 Go 测试与构建，线上 Codex review 检查权限和凭据边界。

撤销：删除 blade-oauth 上对应 deploy key，再删除 blade-agent 的
`BLADE_OAUTH_READ_SSH_KEY` Secret。轮换时先登记新只读公钥并更新 Secret，验证下载
成功后删除旧公钥。私钥不写入仓库、日志或交付文档。

## 本次配置与验证记录

- 用户已启用 deploy keys；2026-09-08 创建 deploy key `162617646`，GitHub 确认
  `read_only=true`、`verified=true`。同日配置 Actions Secret `BLADE_OAUTH_READ_SSH_KEY`。
- 禁用个人 Git 配置和 SSH agent，使用新 key 和全新 GOMODCACHE：下载
  `github.com/blade-hq/blade-oauth/sdk/go@v0.4.18`，编译运行消费程序成功。
- 从两个 Dockerfile 提取的 ba-build 阶段逐字一致；使用其原样指令和临时 SDK 消费
  模块进行无缓存 BuildKit 构建，成功下载 SDK、编译并运行。后续 RUN 确认 secret
  不存在有效内容，镜像归档扫描未发现私钥。
- 两个修改的 GitHub workflow 已通过 actionlint。
