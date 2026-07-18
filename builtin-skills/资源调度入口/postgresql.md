
## 何时使用本技能

当用户需要操作已接入的 PostgreSQL 数据源时使用，包括浏览数据库、查看表结构、查询数据等。

## 前置条件

- 已有数据源配置（config JSON），包含 host、port、user、password、database
- 已安装 `psql` 命令行客户端

## 配置示例

```json
{
  "host": "192.168.1.100",
  "port": 5432,
  "user": "readonly",
  "password": "xxx",
  "database": "analytics",
  "schema": "public"
}
```

## 操作命令

通过 `PGPASSWORD` 环境变量传递密码，避免交互输入。

### 列举数据库

```bash
PGPASSWORD=PASSWORD psql -h HOST -p PORT -U USER -d postgres -c "SELECT datname FROM pg_database WHERE datistemplate = false;"
```

### 列举数据表

```bash
# 使用 psql 元命令
PGPASSWORD=PASSWORD psql -h HOST -p PORT -U USER -d DATABASE -c "\dt"

# 指定 schema
PGPASSWORD=PASSWORD psql -h HOST -p PORT -U USER -d DATABASE -c "\dt schema_name.*"

# 使用 SQL 查询
PGPASSWORD=PASSWORD psql -h HOST -p PORT -U USER -d DATABASE -c "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE';"
```

### 查看表结构

```bash
# 字段和约束详情
PGPASSWORD=PASSWORD psql -h HOST -p PORT -U USER -d DATABASE -c "\d+ table_name"

# 索引
PGPASSWORD=PASSWORD psql -h HOST -p PORT -U USER -d DATABASE -c "SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'table_name';"
```

### 查看表大小

```bash
PGPASSWORD=PASSWORD psql -h HOST -p PORT -U USER -d DATABASE -c "SELECT pg_size_pretty(pg_total_relation_size('table_name'));"
```

### 查询数据

```bash
# 预览前 20 行
PGPASSWORD=PASSWORD psql -h HOST -p PORT -U USER -d DATABASE -c "SELECT * FROM table_name LIMIT 20;"

# 查看行数
PGPASSWORD=PASSWORD psql -h HOST -p PORT -U USER -d DATABASE -c "SELECT COUNT(*) FROM table_name;"

# 条件查询
PGPASSWORD=PASSWORD psql -h HOST -p PORT -U USER -d DATABASE -c "SELECT * FROM orders WHERE status='paid' LIMIT 50;"
```

### 导出数据

```bash
# 导出为 CSV
PGPASSWORD=PASSWORD psql -h HOST -p PORT -U USER -d DATABASE -c "\COPY (SELECT * FROM table_name) TO STDOUT WITH CSV HEADER" > output.csv
```

### 连接参数说明

| 参数 | 说明 |
|------|------|
| `PGPASSWORD=xxx` | 通过环境变量传递密码 |
| `-h HOST` | 主机地址 |
| `-p PORT` | 端口号（默认 5432） |
| `-U USER` | 用户名 |
| `-d DATABASE` | 数据库名 |
| `-c "SQL"` | 执行 SQL 或元命令 |
| `-t` | 仅输出数据行（无表头和行数） |
| `-A` | 非对齐输出 |
| `-F ","` | 设置字段分隔符 |
