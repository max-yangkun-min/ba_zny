# 内置连接器

每个子目录是完整连接器包，name 与目录名一致。包随现有 builtin 镜像路径发布，无需 BH 安装。用户生成包放在沙盒 `$HOME/.blade/connectors/<name>/`，与同名内置包使用不同标识。

ERPNext 不再作为内置连接器预装。原示例包仅保留为 [测试夹具](../../tests/fixtures/connectors/erpnext)，用于验证包发现、认证和生成器保存，不参与内置连接器发现。

包契约以 [解析器](../../ba/internal/host/sessionmcp/connector_contract.go) 为准，来源隔离见 [拆分设计](../../docs/specs/261017-connector-pr-split/design.md)。

## QQ 与网易邮箱

在 BA 或 PA 的连接器列表选择「QQ 邮箱」或「网易邮箱」，在连接卡片填写完整邮箱地址与客户端授权码并提交。每个用户同品牌只有一个连接；更换邮箱时在连接卡片重新填写并连接，QQ 和网易可同时连接。

- QQ 支持 `qq.com`、`foxmail.com`。在 [QQ 邮箱](https://mail.qq.com)「设置 → 账号与安全 → 安全设置」开启 IMAP/SMTP 服务并生成授权码，详见 [官方帮助](https://help.mail.qq.com/detail/106/985)。
- 网易支持普通 `163.com`、`126.com`、`yeah.net`。在对应邮箱网页版「设置 → POP3/SMTP/IMAP」开启 IMAP/SMTP 服务并新增授权码，详见 [官方帮助](https://help.mail.126.com/faq.do?categoryID=90&m=list)。VIP 与企业邮箱不在本期支持范围。

授权码只在连接卡片填写，经宿主与 BA 透传给 SuperWork 验证并加密保存；BA 与 PA 不保存、不记录，授权码不进入聊天消息；不是网页登录密码。服务未开启、授权码失效或邮箱安全策略拦截时，根据提示在邮箱网页处理后重新连接。停用仅关闭 BA 使用；暂停推送和移除账号在连接管理中分别操作。移除账号才会停止 SuperWork 接收并清除其凭据；需要使授权码在其他地方也失效时，请到邮箱网页撤销授权码。

连接后可让智能体搜索、阅读、发送、回复和转发邮件，上传/下载普通附件，修改已读状态，并在服务器支持 MOVE 时移动邮件。转发以原邮件 eml 附件保留原始附件。查询/阅读不会自动标记已读。下载文件放在沙盒且不覆盖已有文件；单封邮件最多 25 MiB、上传附件合计最多 15 MiB，超过限制或网盘式超大附件请使用网页版。

发送结果的「已接收」表示 SMTP 服务器接收，并不保证最终送达；部分拒收会分别列出结果。已发送副本是否保存取决于邮箱服务及设置。若提示发送结果未知，请先按返回的 Message-ID 核对网页版发信记录或向收件人核实；查不到已发送副本也不能证明未发送，勿直接重复发送。新邮件由 SuperWork 在沙盒外接收，普通邮件推送给助手，群发邮件合并摘要；暂停后恢复的积压合并补收。

品牌包仅保留元数据和远程 MCP 声明；部署地址由 BA 服务端绑定，未配置 SuperWork 时不可用。离线部署不接入此邮箱服务。设计与迁移见 [说明](../../docs/specs/261029-mail-managed-by-sw/design.md)。

## GitHub

在「连接 → 代码仓库 → GitHub」进入连接器管理，选择 GitHub 卡片并填写「GitHub 访问令牌」。推荐使用经典令牌（classic）：前往 GitHub「Settings → Developer settings → Personal access tokens → Tokens (classic)」生成，勾选 repo；需要读取组织信息时再勾选 read:org。组织启用了单点登录（SSO）时，还需在令牌列表点击 Configure SSO，为该组织授权。

只使用个人仓库或希望限制到指定仓库时，可以改用细粒度令牌（fine-grained），选择所需仓库并按需授予内容、议题和拉取请求的读写权限。一个细粒度令牌只能属于一个所有者（个人或组织）：选择个人后不能访问公司组织仓库，选择组织后可能需要管理员审批。组织仓库仍需满足组织的令牌访问策略。

仅支持 github.com，不支持 GitHub Enterprise Server；账号需能使用 GitHub Copilot（含免费版）。连接器通过 GitHub 官方 MCP 服务工作，需要沙盒能访问 `https://api.githubcopilot.com/mcp/`；离线部署无法使用该连接器，不影响其他核心功能。

可查询当前账号、仓库、代码与文件、分支、提交、议题、拉取请求和发布版本；可创建与修改议题、添加与修改评论、创建分支、写入文件、创建与修改拉取请求、提交评审和合并。写入工具要求助手执行前说明操作并取得用户确认；实际权限仍由令牌和 GitHub 的仓库策略决定。

令牌只在连接卡片填写，由 BA 加密保存并在调用时注入，不进入聊天，也不写入沙盒 gh/git 配置。令牌过期或权限变化后在连接卡片重新连接。断开连接不会撤销 GitHub 上的令牌，需要撤销时请到 GitHub 设置中操作。

工具定义保存在包内 `github/tools.json`，列举工具不需要令牌。维护者可运行 `GITHUB_TOKEN=$(gh auth token) python3 builtin/connectors/github/scripts/refresh_tools.py` 从官方刷新，仅保留声明的 25 项；缺项会失败且不覆盖快照。提交前审核定义差异；写入确认提示由 BA 使用规则统一添加，不改动官方快照。

## 给智能体的说明书

connector.guide 可声明包内 CONNECTOR.md（含 name/description 的 YAML frontmatter）。连接可用时简介进入 Context，智能体通过该来源的 connector_read_guide 读取。全文在 BA 读取，不复制沙盒；断开后拒绝读取，后续轮次撤下简介。包含行号和 checksum 的输出不超过 20000 Unicode 字符，超限拒绝包。飞书包内的 guide.json 提供五题连接设置与默认规则，SDK connectors.guide(name) 返回 questionnaire；PA 页面直接填写，后端按主题保存，不调用模型。
