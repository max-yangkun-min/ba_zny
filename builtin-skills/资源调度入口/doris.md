
## 何时使用本技能

当用户需要操作已接入的 Doris 数据源时使用。Doris 兼容 MySQL 协议，使用标准 `mysql` 客户端即可连接。

## 前置条件

- 已有数据源配置（config JSON），包含 host、port、user、password、database
- 已安装 `mysql` 命令行客户端
- 默认端口为 **9030**（非 MySQL 的 3306）

## 配置示例

```json
{
  "host": "192.168.1.200",
  "port": 9030,
  "http_port": 8030,
  "user": "root",
  "password": "xxx",
  "database": "analytics_db"
}
```

## 操作命令

Doris 使用 MySQL 协议，命令与 MySQL 完全一致，注意端口为 9030。

### 列举数据库

```bash
mysql -h HOST -P 9030 -u USER -pPASSWORD -e "SHOW DATABASES;"
```

### 列举数据表

```bash
mysql -h HOST -P 9030 -u USER -pPASSWORD DATABASE -e "SHOW TABLES;"
```

### 查看表结构

```bash
# 字段信息
mysql -h HOST -P 9030 -u USER -pPASSWORD DATABASE -e "DESCRIBE table_name;"

# 建表语句
mysql -h HOST -P 9030 -u USER -pPASSWORD DATABASE -e "SHOW CREATE TABLE table_name\G"
```

### 查看分区信息

```bash
mysql -h HOST -P 9030 -u USER -pPASSWORD DATABASE -e "SHOW PARTITIONS FROM table_name;"
```

### 查询数据

```bash
# 预览前 20 行
mysql -h HOST -P 9030 -u USER -pPASSWORD DATABASE -e "SELECT * FROM table_name LIMIT 20;"

# 查看行数
mysql -h HOST -P 9030 -u USER -pPASSWORD DATABASE -e "SELECT COUNT(*) FROM table_name;"

# 聚合查询
mysql -h HOST -P 9030 -u USER -pPASSWORD DATABASE -e "SELECT date, SUM(amount) FROM orders GROUP BY date ORDER BY date DESC LIMIT 10;"
```

### 导出数据

```bash
mysql -h HOST -P 9030 -u USER -pPASSWORD DATABASE -e "SELECT * FROM table_name;" --batch | tr '\t' ',' > output.csv
```

### Doris 特有操作

```bash
# 查看 Tablet 分布
mysql -h HOST -P 9030 -u USER -pPASSWORD DATABASE -e "SHOW TABLETS FROM table_name;"

# 查看导入任务
mysql -h HOST -P 9030 -u USER -pPASSWORD DATABASE -e "SHOW LOAD;"

# Stream Load（通过 HTTP 端口）
curl -u USER:PASSWORD -H "label:load_$(date +%s)" -H "column_separator:," \
  -T data.csv "http://HOST:8030/api/DATABASE/TABLE/_stream_load"
```
