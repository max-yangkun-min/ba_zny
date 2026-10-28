# 内置连接器

每个子目录是完整连接器包，name 与目录名一致。包随现有 builtin 镜像路径发布，无需 BH 安装。用户生成包放在沙盒 `$HOME/.blade/connectors/<name>/`，与同名内置包使用不同标识。

ERPNext 不再作为内置连接器预装。原示例包仅保留为 [测试夹具](../../tests/fixtures/connectors/erpnext)，用于验证包发现、认证和生成器保存，不参与内置连接器发现。

包契约以 [解析器](../../ba/internal/host/sessionmcp/connector_contract.go) 为准，来源隔离见 [拆分设计](../../docs/specs/261017-connector-pr-split/design.md)。

## QQ 与网易邮箱

在 BA 或 PA 的连接器列表选择「QQ 邮箱」或「网易邮箱」，填写完整邮箱地址与客户端授权码并连接。每个用户同品牌只有一个连接；更换邮箱时重新配置即可替换，QQ 和网易可同时连接。

- QQ 支持 `qq.com`、`foxmail.com`。在 [QQ 邮箱](https://mail.qq.com)「设置 → 账号与安全 → 安全设置」开启 IMAP/SMTP 服务并生成授权码，详见 [官方帮助](https://help.mail.qq.com/detail/106/985)。
- 网易支持普通 `163.com`、`126.com`、`yeah.net`。在对应邮箱网页版「设置 → POP3/SMTP/IMAP」开启 IMAP/SMTP 服务并新增授权码，详见 [官方帮助](https://help.mail.126.com/faq.do?categoryID=90&m=list)。VIP 与企业邮箱不在本期支持范围。

授权码通过连接表单填写，不发到聊天中；不是网页登录密码。服务未开启、授权码失效或邮箱安全策略拦截时，根据提示在邮箱网页处理后重新连接。断开连接会清除 BA 保存的个人配置；需要使授权码在其他地方也失效时，请到邮箱网页撤销授权码。

连接后可让智能体搜索、阅读、发送、回复和转发邮件，上传/下载普通附件，修改已读状态，并在服务器支持 MOVE 时移动邮件。转发以原邮件 eml 附件保留原始附件。查询/阅读不会自动标记已读。下载文件放在沙盒且不覆盖已有文件；单封邮件最多 25 MiB、上传附件合计最多 15 MiB，超过限制或网盘式超大附件请使用网页版。

发送结果的「已接收」表示 SMTP 服务器接收，并不保证最终送达；部分拒收会分别列出结果。已发送副本是否保存取决于邮箱服务及设置。若提示发送结果未知，请先按返回的 Message-ID 核对网页版发信记录或向收件人核实；查不到已发送副本也不能证明未发送，勿直接重复发送。本期连接器按需访问，不提供持续监听或主动提醒。

公共运行时源为 `builtin/connector_runtime/mail.py`。修改后执行 `python3 scripts/sync_mail_connectors.py`，同步两个自包含包；`--check` 可检查同步状态。设计与验收见 [说明](../../docs/specs/261027-mail-connectors/design.md)。
