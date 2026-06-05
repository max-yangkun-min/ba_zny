
## 何时使用本技能

当用户需要操作已接入的 IMAP 邮箱数据源时使用，包括：
- 浏览邮箱文件夹列表
- 查看邮件列表（支持按日期、发件人、主题搜索）
- 读取邮件内容
- 下载邮件附件

## 前置条件

- 已有数据源配置文件（config.json），包含 host、port、user、password、ssl 等连接信息
- 无需额外 Python 依赖（使用 imaplib、email 标准库）

## 配置文件示例

```json
{
  "host": "imap.example.com",
  "port": 993,
  "user": "user@example.com",
  "password": "xxx",
  "ssl": true
}
```

## 脚本使用

### 列举文件夹

```bash
python .agent/skills/builtin/资源调度入口/scripts/imap/list_folders.py --config config.json
```

### 列举邮件

```bash
python .agent/skills/builtin/资源调度入口/scripts/imap/list_emails.py --config config.json
python .agent/skills/builtin/资源调度入口/scripts/imap/list_emails.py --config config.json --folder INBOX --limit 50
python .agent/skills/builtin/资源调度入口/scripts/imap/list_emails.py --config config.json --since "01-Apr-2026" --from-addr "boss@example.com"
python .agent/skills/builtin/资源调度入口/scripts/imap/list_emails.py --config config.json --subject "报告"
```

### 读取邮件

```bash
python .agent/skills/builtin/资源调度入口/scripts/imap/read_email.py --config config.json --uid 12345
python .agent/skills/builtin/资源调度入口/scripts/imap/read_email.py --config config.json --folder INBOX --uid 12345
```

### 下载附件

```bash
python .agent/skills/builtin/资源调度入口/scripts/imap/download_attachment.py --config config.json --uid 12345
python .agent/skills/builtin/资源调度入口/scripts/imap/download_attachment.py --config config.json --uid 12345 --output-dir /tmp/attachments
```

## 脚本列表

| 脚本 | 说明 | 主要参数 |
|------|------|----------|
| `.agent/skills/builtin/资源调度入口/scripts/imap/list_folders.py` | 列举邮箱文件夹 | `--config` |
| `.agent/skills/builtin/资源调度入口/scripts/imap/list_emails.py` | 列举邮件（支持搜索） | `--config`, `--folder`, `--limit`, `--since`, `--from-addr`, `--subject` |
| `.agent/skills/builtin/资源调度入口/scripts/imap/read_email.py` | 读取邮件内容 | `--config`, `--folder`, `--uid` |
| `.agent/skills/builtin/资源调度入口/scripts/imap/download_attachment.py` | 下载邮件附件 | `--config`, `--folder`, `--uid`, `--output-dir` |
