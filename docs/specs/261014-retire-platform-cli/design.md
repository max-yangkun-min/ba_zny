# 已迁移平台 CLI 退出

基线 f2b226d60，关联 #3533，承接 #3531。已迁移的 31 个操作只通过 Go platform_inspect/platform_run 提供，不保留 CLI 别名、转发或外部脚本兼容。

删除 memory、bg、kanban（含 project）、port、project、ui 命令实现、注册、专属输出格式和测试。session 删除 list/search/history/files/find-file；room 删除 read/say/show/files ls；topic 删除 files ls。尚未迁移的文件传输及 session tree 仍保留，其支持函数随实际消费者保留。elite-design 未迁移，仍用同一看板 API，保留其最小 ID 校验、当前会话看板定位和路径构造，收归 elite-design；resource 仍需要的单行文本格式及可选查询参数收归 resource；chat 等待结果仍消费的消息类型和内容格式收归 chat。

领域 API 被 lazy 工具、Web 和剩余 CLI 共用，不删除 API、数据库或工作区事件。通用 _meta.ui 提取仍是插件等工具的结果协议，不属于 CLI 专属逻辑，不删除。此次不改变历史/流式投影、不扩展 daemon 能力、不整体迁移 Python 业务服务、不发版或部署。

覆盖入口：CLI root help 与部分迁移命令组、CLI README、内置 Skill/角色/运行提示、软件工厂 starter 模板、Web GitHub/飞书/企业微信连接生成提示。既有 lazy spec 去掉未经用户要求的 CLI 保留约定。历史设计记录不全量改写。

验收：CLI 全量 go test/vet、Linux 编译及实际 help/旧命令拒绝检查；Go platform 工具相关测试；在保留的文件传输和 elite-design 测试中验证共享依赖未被误删。文案和静态命令注册不新增重复测试。

## 验证证据

- 本地 Linux 容器（mbp-s1-cli-build:4edede22，Go 1.24.13）挂载当前 worktree，`GOWORK=off go test ./... && go vet ./...` 全通过；覆盖保留的 chat、elite-design、文件传输、browser、PocketBase、daemon 等现有用例。
- `CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath` 通过；macOS CLI 编译通过。macOS 全量测试存在 Linux 专属 PocketBase 用例失败与既有 Darwin unsafe.Pointer vet 告警，因此使用实际 Linux 验证，不修改无关生产实现。
- `cd ba && go test ./internal/runner/tools ./internal/runner/serverapi ./internal/server` 及同范围 `go vet` 通过，包含原生 UI Engine 流式/历史验证与签名平台 API 集成。
- 实际二进制帮助检查：root 无 memory/bg/kanban/port/project/ui；session 仅 copy-dir/copy-file/tree/upload/upload-skill；room files 与 topic files 仅 get/put。六个已删除顶层命令返回 unknown command；十个已删除子命令仅按 Cobra 命令组默认行为显示帮助，没有 API 执行入口。
- 退役构造函数、专属校验/渲染函数扫描零命中；内置 Skill、Solution 角色/Skill、运行时提示与 starter 模板无退役命令调用引导。相关 Skill 已在 #3531 切换，此次无需再增加规则。
- `git diff --check` 通过。未发版或部署。

Review 补全：Web connection-prompts 的三条连接流程改用 inspect background / run background.logs，保持 BgBash 非阻塞登录及原有轮询/授权行为；更新现有三条断言。全仓扫描其余命中仅为旧事件名称、历史/解析 fixture、反向断言和代码注释，没有实际命令执行或智能体引导。

连接提示验证：本地 Linux Web 构建容器运行现有 connection-prompts.test.ts，4 个用例通过，覆盖三家登录指引和 provider 解析。AGENTS.md 是指向 CLAUDE.md 的仓库符号链接，开发约定通过同一源文件新增“系统级工具优先 lazy tool”规则。
