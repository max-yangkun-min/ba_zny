# MCP 元数据固定制品

关联 #2277，沿用 #2270 的 runtime 调用、取消不卸载和历史卡片语义。

## 交付链

从 blade-hq/mcp2cli 的完整 SHA 构建纯 Python wheel。GitHub Actions 固定 uv 0.11.8、uv_build 0.9.5 与 SOURCE_DATE_EPOCH，先用真实 stdio JSON-RPC fixture 验证直接调用及持久化 session 的工具调用、工具列表、资源列表和资源读取，再上传 wheel、SHA256SUMS、SOURCE_COMMIT。流水线产物随 BA 源码固定，避免离线镜像构建依赖 GitHub 登录和 Actions 制品保留期；源码 LICENSE 保留在 wheel 中。

镜像 COPY wheel 后先校验 SHA256，再 --no-index --no-deps 安装。常规 requirements 提供运行依赖，禁止回落 PyPI mcp2cli 或运行时下载源码。校验失败直接中止构建。依赖安装与 fixture 可在隔离容器断网执行。

## 输出与消费

mcp2cli 的工具发现保留 canonical `_meta` 和完整工具 wire 信息，同时保留既有 CLI name/toolName/parameters。资源读取保留 contents 中的全部文本与 blob。tool call/resource 的 meta 别名不改写业务 structuredContent；Python 与 Go UI 提取都接受 meta/_meta，枚举两个别名至首个有效 UI，只删除实际承载 UI 的容器，保留独立业务 metadata。新增 Apps 布局字段与读取留档由 #2284 承接。

## 验证与非目标

真实 fixture 不依赖公网，包含资源 MIME、UI CSP/permissions、多个 content 项；Python/Go 验证别名和业务字段保留。个人 box 使用独立测试镜像，不改运行中容器。本 PR 不修改选择状态、BA 认证扩展、普通 MCP 调用入口，不启用 session daemon；session 仅作 fork 输出一致性验收。

## 制品来源

- Fork：https://github.com/blade-hq/mcp2cli ，版本 `3.7.0+blade.2`，完整 SHA 见随包 SOURCE_COMMIT。
- 构建流水线：https://github.com/blade-hq/blade-agent/actions/runs/34227865396 （构建、fixture、上传成功；更新前旧制品的哈希比对按预期失败，替换后的 PR CI 必须全部通过）。
- 48 KB 纯 Python wheel 含 MIT LICENSE；SHA256SUMS 校验发行字节，CI 重建并比较随源码固定的哈希与来源。

## 隔离镜像验收

个人 box 的 sandbox v0.0.30 作为已有基础层，先前 `3.7.0+blade.1` 的独立镜像 `ba2277-mcp-metadata:check` 使用 `docker build --network none --pull=false` 安装当时的流水线 wheel 与预取的 mcp 2.1.1 wheel。构建与运行阶段分别完成 8 条 fixture 命令，均通过；不修改原基础镜像或运行中服务。回到原基础镜像实测仍为 mcp2cli 3.3.1 / mcp 1.27.1，回滚以镜像引用切回，不改配置。此证据覆盖本次安装层，不冒充整个 sandbox Dockerfile 的全量重建。

无 properties 或仅 additionalProperties 的 MCP 工具也支持 `--stdin`，App 回调可以统一传入 JSON；fixture 在直接连接与 session 都通过 `--stdin` 传复杂 JSON 调用无声明参数工具。

工具调用 JSON 附加 CLI 权威回执 `mcp2cliCall: {toolName, arguments}`：使用实际 wire 名与已解析参数，并覆盖 server 同名伪造。direct/session 一致，list/read 不附加；#2284 在 runtime 返回后、core normalize 前按可信入口消费原始回执。本 PR 的 Python/Go 提取与持久化 normalization 独立剥离形状有效的回执（即使无 UI），不依赖 Apps 处理器已经接线，保留业务 structuredContent 与其他 metadata。普通 HTTP header 在 SDK factory 内按 Latin-1 编码，合法 obs-text 可用，origin guard 仍在同一 client 上。

## 工具别名漂移跟进

远端新增自然名 foo-bar-2 时，旧 foo_bar→foo-bar-2 映射可能变成指向另一工具。固定客户端升级为 3.7.0+blade.2；调用方通过全局 `--expect-tool-name <wire id>` 声明预期身份，客户端在 direct/session 解析 CLI 别名后、读取 stdin 与 tools/call 前核对。不匹配 exit2，零工具调用；调用方应重新发现，不自动执行另一个工具。省略可选 description 的工具也可调用。

制品由 run 34227865396 构建与 fixture 验证（旧 vendor 比对失败为更新前预期，替换后 PR CI 必须全绿）。box `/tmp/ba2277-alias-check` 在已有验收镜像上离线增量安装，真实变更工具清单，验证 direct/session 错配零 tools/call、正确新别名仅调用原 wire id。不重跑无关的完整部署矩阵。
