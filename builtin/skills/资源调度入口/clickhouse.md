
## 何时使用本技能

当用户需要操作已接入的 ClickHouse 数据源时使用，包括浏览数据库、查看表结构、查询数据等。

## 前置条件

- 已有数据源配置（config JSON），包含 host、port、user、password、database
- 已安装 `clickhouse-client` 或可通过 HTTP 接口访问

## 配置示例

```json
{
  "host": "192.168.1.100",
  "port": 9000,
  "http_port": 8123,
  "user": "default",
  "password": "xxx",
  "database": "analytics",
  "protocol": "native"
}
```

## 操作命令（Native 协议）

### 列举数据库

```bash
clickhouse-client --host HOST --port 9000 --user USER --password PASSWORD --query "SHOW DATABASES"
```

### 列举数据表

```bash
clickhouse-client --host HOST --port 9000 --user USER --password PASSWORD -d DATABASE --query "SHOW TABLES"
```

### 查看表结构

```bash
# 字段信息
clickhouse-client --host HOST --port 9000 --user USER --password PASSWORD -d DATABASE --query "DESCRIBE TABLE table_name"

# 建表语句
clickhouse-client --host HOST --port 9000 --user USER --password PASSWORD -d DATABASE --query "SHOW CREATE TABLE table_name"
```

### 查询数据

```bash
# 预览
clickhouse-client --host HOST --port 9000 --user USER --password PASSWORD -d DATABASE --query "SELECT * FROM table_name LIMIT 20"

# 行数
clickhouse-client --host HOST --port 9000 --user USER --password PASSWORD -d DATABASE --query "SELECT count() FROM table_name"

# 条件查询
clickhouse-client --host HOST --port 9000 --user USER --password PASSWORD -d DATABASE --query "SELECT * FROM events WHERE date = today() LIMIT 50"
```

### 导出数据

```bash
# 导出为 CSV
clickhouse-client --host HOST --port 9000 --user USER --password PASSWORD -d DATABASE --query "SELECT * FROM table_name FORMAT CSVWithNames" > output.csv

# 导出为 JSON
clickhouse-client --host HOST --port 9000 --user USER --password PASSWORD -d DATABASE --query "SELECT * FROM table_name LIMIT 100 FORMAT JSONEachRow" > output.json
```

## 操作命令（HTTP 协议）

也可通过 HTTP 端口（默认 8123）用 curl 查询：

```bash
# 查询
curl "http://HOST:8123/?user=USER&password=PASSWORD&database=DATABASE" --data-binary "SELECT * FROM table_name LIMIT 20"

# 导出 CSV
curl "http://HOST:8123/?user=USER&password=PASSWORD&database=DATABASE" --data-binary "SELECT * FROM table_name FORMAT CSVWithNames" > output.csv
```

### 连接参数说明

| 参数 | 说明 |
|------|------|
| `--host HOST` | 主机地址 |
| `--port PORT` | Native 端口（默认 9000） |
| `--user USER` | 用户名（默认 default） |
| `--password PASSWORD` | 密码 |
| `-d DATABASE` | 数据库名 |
| `--query "SQL"` | 执行查询 |
| `--secure` | 启用安全连接 |
| `FORMAT xxx` | 输出格式：TabSeparated / CSVWithNames / JSONEachRow / Pretty |
