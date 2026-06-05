
## 何时使用本技能

当用户需要操作已接入的 Elasticsearch 数据源时使用，包括查看集群状态、浏览索引、查看映射、搜索数据等。

## 前置条件

- 已有数据源配置（config JSON），包含 hosts、认证信息
- 已安装 `curl`

## 配置示例

```json
{
  "hosts": ["https://es1:9200", "https://es2:9200"],
  "user": "elastic",
  "password": "xxx",
  "ssl_verify": true
}
```

或使用 API Key 认证：

```json
{
  "hosts": ["https://es1:9200"],
  "api_key": "base64_encoded_key",
  "ssl_verify": false
}
```

## 操作命令

认证方式二选一：
- 用户名密码：`-u USER:PASSWORD`
- API Key：`-H "Authorization: ApiKey API_KEY"`

如果 ssl_verify 为 false，加 `--insecure` 参数。

### 集群健康

```bash
curl -s -u USER:PASSWORD "https://HOST:9200/_cluster/health?pretty"
```

### 列举索引

```bash
# 表格格式
curl -s -u USER:PASSWORD "https://HOST:9200/_cat/indices?v&s=index"

# 按大小排序
curl -s -u USER:PASSWORD "https://HOST:9200/_cat/indices?v&s=store.size:desc"

# JSON 格式
curl -s -u USER:PASSWORD "https://HOST:9200/_cat/indices?format=json&s=index" | python3 -m json.tool
```

### 查看索引映射

```bash
curl -s -u USER:PASSWORD "https://HOST:9200/INDEX_NAME/_mapping?pretty"
```

### 查看索引设置

```bash
curl -s -u USER:PASSWORD "https://HOST:9200/INDEX_NAME/_settings?pretty"
```

### 查看文档数

```bash
curl -s -u USER:PASSWORD "https://HOST:9200/_cat/count/INDEX_NAME?v"
```

### 搜索数据

```bash
# 查看前 10 条
curl -s -u USER:PASSWORD "https://HOST:9200/INDEX_NAME/_search?pretty&size=10"

# 条件搜索
curl -s -u USER:PASSWORD "https://HOST:9200/INDEX_NAME/_search?pretty" \
  -H "Content-Type: application/json" \
  -d '{"query": {"match": {"status": "active"}}, "size": 10}'

# 多条件搜索
curl -s -u USER:PASSWORD "https://HOST:9200/INDEX_NAME/_search?pretty" \
  -H "Content-Type: application/json" \
  -d '{
    "query": {
      "bool": {
        "must": [
          {"match": {"status": "active"}},
          {"range": {"created_at": {"gte": "2026-04-01"}}}
        ]
      }
    },
    "size": 20,
    "sort": [{"created_at": "desc"}]
  }'

# 聚合统计
curl -s -u USER:PASSWORD "https://HOST:9200/INDEX_NAME/_search?pretty" \
  -H "Content-Type: application/json" \
  -d '{
    "size": 0,
    "aggs": {
      "by_status": {
        "terms": {"field": "status.keyword"}
      }
    }
  }'
```

### 查看指定文档

```bash
curl -s -u USER:PASSWORD "https://HOST:9200/INDEX_NAME/_doc/DOC_ID?pretty"
```

### 连接参数说明

| 参数 | 说明 |
|------|------|
| `-s` | 静默模式 |
| `-u USER:PASSWORD` | 基本认证 |
| `-H "Authorization: ApiKey KEY"` | API Key 认证 |
| `--insecure` | 跳过 SSL 验证 |
| `?pretty` | 格式化 JSON 输出 |
| `?v` | 显示列头（_cat API） |
| `?s=field:desc` | 排序 |
