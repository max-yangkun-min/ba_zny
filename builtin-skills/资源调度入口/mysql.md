
## 何时使用本技能

当用户需要操作已接入的 MySQL 数据源时使用，包括浏览数据库、查看表结构、查询数据等。

## 前置条件

- 已有数据源配置（config JSON），包含 host、port、user、password、database
- 已安装 `mysql` 命令行客户端

## 配置示例

```json
{
  "host": "192.168.1.100",
  "port": 3306,
  "user": "readonly",
  "password": "xxx",
  "database": "orders_db",
  "charset": "utf8mb4"
}
```

## 操作命令

以下命令中，将 HOST / PORT / USER / PASSWORD / DATABASE 替换为配置中的实际值。

### 列举数据库

```bash
mysql -h HOST -P PORT -u USER -pPASSWORD -e "SHOW DATABASES;"
```

### 选择数据库 & 列举数据表

```bash
mysql -h HOST -P PORT -u USER -pPASSWORD DATABASE -e "SHOW TABLES;"
```

### 查看表结构

```bash
# 字段信息
mysql -h HOST -P PORT -u USER -pPASSWORD DATABASE -e "DESCRIBE table_name;"

# 完整建表语句
mysql -h HOST -P PORT -u USER -pPASSWORD DATABASE -e "SHOW CREATE TABLE table_name\G"

# 索引信息
mysql -h HOST -P PORT -u USER -pPASSWORD DATABASE -e "SHOW INDEX FROM table_name;"
```

### 查看表状态

```bash
mysql -h HOST -P PORT -u USER -pPASSWORD DATABASE -e "SHOW TABLE STATUS;"
```

### 查询数据

```bash
# 预览前 20 行
mysql -h HOST -P PORT -u USER -pPASSWORD DATABASE -e "SELECT * FROM table_name LIMIT 20;"

# 查看行数
mysql -h HOST -P PORT -u USER -pPASSWORD DATABASE -e "SELECT COUNT(*) FROM table_name;"

# 条件查询
mysql -h HOST -P PORT -u USER -pPASSWORD DATABASE -e "SELECT * FROM orders WHERE status='paid' LIMIT 50;"
```

### 导出数据

```bash
# 导出为 TSV
mysql -h HOST -P PORT -u USER -pPASSWORD DATABASE -e "SELECT * FROM table_name;" --batch > output.tsv

# 导出为 CSV
mysql -h HOST -P PORT -u USER -pPASSWORD DATABASE -e "SELECT * FROM table_name;" --batch | tr '\t' ',' > output.csv
```

### 连接参数说明

| 参数 | 说明 |
|------|------|
| `-h HOST` | 主机地址 |
| `-P PORT` | 端口号（默认 3306） |
| `-u USER` | 用户名 |
| `-pPASSWORD` | 密码（-p 后紧跟密码，无空格） |
| `DATABASE` | 数据库名 |
| `--batch` | 批量输出模式（TAB 分隔） |
| `--skip-column-names` | 不显示列头 |
| `--ssl` | 启用 SSL 连接 |
| `-e "SQL"` | 执行 SQL 语句 |
