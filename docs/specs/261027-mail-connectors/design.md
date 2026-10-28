# QQ 与网易邮箱内置连接器

## 范围与约定

用户确认先做 QQ 与网易邮箱；每用户每品牌只允许一个账号。网易入口覆盖普通 163.com、126.com、yeah.net；QQ 入口覆盖 qq.com、foxmail.com。重新连接替换旧账号，复用现有 `(owner_id, connector_id)` 主键及配置修订检查，不增加账号表或迁移。

本期交付按需搜索、读取、收发/回复/转发、普通附件下载上传、已读状态和服务器支持的移动。持续收件、主动提醒、企业邮箱、VIP 域名、撤回、永久删除及服务商网盘附件不在本期范围。现有飞书和 SuperWork 链路不变；本期不发布或部署。

## 代码设计

两个品牌分别提供 `builtin/connectors/{qq-mail,netease-mail}` 包，沿用已有 schema 表单、个人加密配置、connect/verify/disconnect 生命周期与 lazy MCP 工具。PA 通过 BA 通用连接器 API 展示与配置，无需品牌专属 UI、SDK 或服务端路由。

邮件协议由 Python 标准库 imaplib、smtplib、email 实现，运行于沙盒独立 stdio 进程，同步网络 IO 不进入 Python 业务服务的 asyncio event loop。固定官方服务器、TLS 证书校验、993/465 端口；不接受用户指定服务器。授权码只由每次调用的私有 `_meta` 注入，不写环境、磁盘、连接结果或日志。

公共源在 `builtin/connector_runtime/mail.py`。连接器私有快照禁止包外依赖和符号链接，因此用 `scripts/sync_mail_connectors.py` 将同一运行时物化为两个自包含包内的 `server.py`；测试检查两份与公共源一致。无安装依赖和额外镜像构建步骤。

## 生命周期与失败

connect/verify 分别验证 IMAP 收件箱访问及 SMTP 登录，均成功才返回 connected。网易支持 IMAP ID 的服务器在登录后声明客户端身份。断开由现有平台删除个人凭据完成，无服务商常驻会话。

邮件引用绑定账号、文件夹、UIDVALIDITY 和 UID，用授权码签名；改账号/授权码及 UIDVALIDITY 变化后拒绝旧引用，防止同一 UID 指向其他邮件。读取使用 BODY.PEEK，不隐式修改已读状态。中文文件夹采用 IMAP modified UTF-7，搜索使用 UTF-8 字面量。移动仅使用服务器 MOVE，不使用全局 EXPUNGE，避免删除其他客户端标记的邮件。

非 ASCII 搜索条件使用 IMAP 同步 literal（字节长度标记及服务器 continuation），不直接放进 quoted string。imaplib 每条命令支持一个 literal，因此多个非 ASCII 条件分别查询并交集 UID，保留 AND 语义；日期、未读和 ASCII 条件附在首次查询，最终按 UID 倒序分页。协议测试使用真实 imaplib 序列化与内存响应流验证多条件的线缆字节及交集，无外网依赖。

发送固定使用当前连接账号，收件人不由邮件正文自动授权。用户通过已有工具调用表达发送意图；不增加额外业务审批状态机。SMTP 成功仅表示服务器接收；部分拒收分别返回已接收和被拒收地址。提交期间断线返回 OUTCOME_UNKNOWN 和预生成 Message-ID，要求核对后再决定重发；清理连接失败不覆盖成功结果，不自动重试发送。

邮件获取、正文输出及附件大小有显式边界，超限返回可理解错误。附件下载由调用者指定沙盒路径，排他创建，不覆盖现有文件。外部邮件内容只作为数据返回。

## 覆盖与验收

入口：BA builtin 扫描 → 私有快照 → MCP stdio → 生命周期/业务工具；消费者：BA/PA 目录、共享 schema 表单、lazy tools。不存在新增 REST/Socket 事件或 SDK 字段。使用现有凭据过滤和单账号覆盖语义。

自动测试覆盖品牌参数与包发现、MCP 协议、中文 MIME/搜索/文件夹、账号切换和旧 UID、无副作用读取、附件处理、SMTP 部分失败/未知结果和凭据不回显。补跑既有连接器和配置测试。真实服务商登录、风控及收发验收需要有效测试账号，离线测试不能替代该证据。

## 实现验证记录

基线：main `c0a9b8da5`。实现见本期 PR，关联 issue #3999。

- 邮件运行时新增 48 项测试（含两品牌隔离目录 stdio 启动）；协议服务由离线 fake 提供，未向真实收件人发信。
- 既有 ERPNext 夹具与连接器生成保存回归 29 项通过；本期邮件测试最终追加了临时断网不误判授权失效的回归。
- Go `go test ./internal/host/sessionmcp ./internal/host/pluginconfig ./internal/server` 三包通过，包括真实内置包私有快照发现、个人授权码过滤、同品牌账号覆盖及品牌并存。
- 对公共源、两份物化文件、同步脚本和测试执行 Ruff，通过；同步一致性与 Git whitespace 检查通过。
- PA 的普通字符串/秘密字段及字段说明使用现有通用表单；未新增或修改前端代码，未做浏览器实际连接验收。
- 未持有有效测试邮箱授权码，真实 QQ/网易登录、风控、SMTP 投递及沙盒网络可达性尚未验证；未发版部署。SMTP 是否保存已发送副本取决于服务商及设置，查不到副本不代表未发送。
