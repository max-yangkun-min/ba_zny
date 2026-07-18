
## 何时使用本技能

当用户需要操作已接入的 Redis 数据源时使用，包括查看数据库信息、浏览 Key、读取数据等。

## 前置条件

- 已有数据源配置（config JSON），包含 host、port、password、db
- 已安装 `redis-cli`

## 配置示例

```json
{
  "host": "redis.internal",
  "port": 6379,
  "password": "xxx",
  "db": 0
}
```

## 操作命令

### 查看数据库概况

```bash
# 查看所有数据库的 Key 数量
redis-cli -h HOST -p PORT -a PASSWORD INFO keyspace

# 当前数据库 Key 总数
redis-cli -h HOST -p PORT -a PASSWORD -n DB DBSIZE

# 服务器信息
redis-cli -h HOST -p PORT -a PASSWORD INFO server
```

### 浏览 Key

```bash
# 扫描 Key（生产环境安全，替代 KEYS）
redis-cli -h HOST -p PORT -a PASSWORD -n DB --scan --pattern "*"

# 按模式匹配
redis-cli -h HOST -p PORT -a PASSWORD -n DB --scan --pattern "user:*"
redis-cli -h HOST -p PORT -a PASSWORD -n DB --scan --pattern "order:*" --count 50

# 随机获取一个 Key
redis-cli -h HOST -p PORT -a PASSWORD -n DB RANDOMKEY
```

### 查看 Key 信息

```bash
# 查看类型
redis-cli -h HOST -p PORT -a PASSWORD -n DB TYPE key_name

# 查看 TTL
redis-cli -h HOST -p PORT -a PASSWORD -n DB TTL key_name

# 查看编码方式
redis-cli -h HOST -p PORT -a PASSWORD -n DB OBJECT ENCODING key_name

# 查看内存占用
redis-cli -h HOST -p PORT -a PASSWORD -n DB MEMORY USAGE key_name
```

### 读取数据（按类型）

```bash
# String 类型
redis-cli -h HOST -p PORT -a PASSWORD -n DB GET key_name

# Hash 类型
redis-cli -h HOST -p PORT -a PASSWORD -n DB HGETALL key_name
redis-cli -h HOST -p PORT -a PASSWORD -n DB HGET key_name field_name

# List 类型
redis-cli -h HOST -p PORT -a PASSWORD -n DB LRANGE key_name 0 -1
redis-cli -h HOST -p PORT -a PASSWORD -n DB LLEN key_name

# Set 类型
redis-cli -h HOST -p PORT -a PASSWORD -n DB SMEMBERS key_name
redis-cli -h HOST -p PORT -a PASSWORD -n DB SCARD key_name

# Sorted Set 类型
redis-cli -h HOST -p PORT -a PASSWORD -n DB ZRANGE key_name 0 -1 WITHSCORES
redis-cli -h HOST -p PORT -a PASSWORD -n DB ZCARD key_name
```

### 连接参数说明

| 参数 | 说明 |
|------|------|
| `-h HOST` | 主机地址 |
| `-p PORT` | 端口号（默认 6379） |
| `-a PASSWORD` | 密码 |
| `-n DB` | 数据库编号（默认 0） |
| `--scan` | 使用 SCAN 迭代（安全） |
| `--pattern` | Key 匹配模式 |
| `--no-auth-warning` | 隐藏密码警告 |
