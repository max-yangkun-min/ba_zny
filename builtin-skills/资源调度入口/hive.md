
## 何时使用本技能

当用户需要操作已接入的 Hive 数据仓库时使用，包括浏览数据库、查看表结构、查询数据等。

## 前置条件

- 已有数据源配置（config JSON），包含 host、port、user、password、database
- 已安装 `beeline`（HiveServer2 客户端）

## 配置示例

```json
{
  "host": "hive-server",
  "port": 10000,
  "user": "hive",
  "password": "xxx",
  "database": "default",
  "auth_mechanism": "PLAIN"
}
```

## 操作命令

### 列举数据库

```bash
beeline -u "jdbc:hive2://HOST:PORT/" -n USER -p PASSWORD --silent=true -e "SHOW DATABASES;"
```

### 列举数据表

```bash
beeline -u "jdbc:hive2://HOST:PORT/DATABASE" -n USER -p PASSWORD --silent=true -e "SHOW TABLES;"
```

### 查看表结构

```bash
# 字段信息
beeline -u "jdbc:hive2://HOST:PORT/DATABASE" -n USER -p PASSWORD --silent=true -e "DESCRIBE table_name;"

# 详细信息（含分区、存储格式等）
beeline -u "jdbc:hive2://HOST:PORT/DATABASE" -n USER -p PASSWORD --silent=true -e "DESCRIBE FORMATTED table_name;"

# 建表语句
beeline -u "jdbc:hive2://HOST:PORT/DATABASE" -n USER -p PASSWORD --silent=true -e "SHOW CREATE TABLE table_name;"
```

### 查看分区

```bash
beeline -u "jdbc:hive2://HOST:PORT/DATABASE" -n USER -p PASSWORD --silent=true -e "SHOW PARTITIONS table_name;"
```

### 查询数据

```bash
# 预览
beeline -u "jdbc:hive2://HOST:PORT/DATABASE" -n USER -p PASSWORD --silent=true -e "SELECT * FROM table_name LIMIT 20;"

# 行数
beeline -u "jdbc:hive2://HOST:PORT/DATABASE" -n USER -p PASSWORD --silent=true -e "SELECT COUNT(*) FROM table_name;"

# 条件查询
beeline -u "jdbc:hive2://HOST:PORT/DATABASE" -n USER -p PASSWORD --silent=true -e "SELECT * FROM orders WHERE dt='2026-04-01' LIMIT 50;"
```

### 导出数据

```bash
# 导出为 TSV
beeline -u "jdbc:hive2://HOST:PORT/DATABASE" -n USER -p PASSWORD --silent=true --outputformat=tsv2 -e "SELECT * FROM table_name LIMIT 1000;" > output.tsv

# 导出为 CSV
beeline -u "jdbc:hive2://HOST:PORT/DATABASE" -n USER -p PASSWORD --silent=true --outputformat=csv2 -e "SELECT * FROM table_name LIMIT 1000;" > output.csv
```

### 连接参数说明

| 参数 | 说明 |
|------|------|
| `-u "jdbc:hive2://HOST:PORT/DB"` | JDBC 连接 URL |
| `-n USER` | 用户名 |
| `-p PASSWORD` | 密码 |
| `-e "SQL"` | 执行 HiveQL |
| `--silent=true` | 静默模式 |
| `--outputformat=csv2` | CSV 输出格式 |
| `--outputformat=tsv2` | TSV 输出格式 |

### Kerberos 认证

如果使用 Kerberos，需先获取票据，连接 URL 格式不同：

```bash
kinit -kt /path/to/keytab principal@REALM
beeline -u "jdbc:hive2://HOST:PORT/DATABASE;principal=hive/_HOST@REALM" -e "SHOW TABLES;"
```
