
## 何时使用本技能

当用户需要操作已接入的 POP3 邮箱数据源时使用，包括：
- 查看邮箱统计信息（邮件数量、总大小）
- 浏览邮件列表
- 读取邮件内容

注意：POP3 协议不支持文件夹，仅可访问收件箱。所有操作均为只读，不会删除邮件。

## 前置条件

- 已有数据源配置文件（config.json），包含 host、port、user、password、ssl 等连接信息
- 无需额外 Python 依赖（使用 poplib、email 标准库）

## 配置文件示例

```json
{
  "host": "pop.example.com",
  "port": 995,
  "user": "user@example.com",
  "password": "xxx",
  "ssl": true
}
```

## 脚本使用

### 邮箱统计

```bash
python .agent/skills/builtin/资源调度入口/scripts/pop3/stat.py --config config.json
```

### 列举邮件

```bash
python .agent/skills/builtin/资源调度入口/scripts/pop3/list_emails.py --config config.json
python .agent/skills/builtin/资源调度入口/scripts/pop3/list_emails.py --config config.json --limit 50
```

### 读取邮件

```bash
python .agent/skills/builtin/资源调度入口/scripts/pop3/read_email.py --config config.json --index 1
```

## 脚本列表

| 脚本 | 说明 | 主要参数 |
|------|------|----------|
| `.agent/skills/builtin/资源调度入口/scripts/pop3/stat.py` | 查看邮箱统计信息 | `--config` |
| `.agent/skills/builtin/资源调度入口/scripts/pop3/list_emails.py` | 列举最近邮件 | `--config`, `--limit` |
| `.agent/skills/builtin/资源调度入口/scripts/pop3/read_email.py` | 读取指定邮件内容 | `--config`, `--index` |
