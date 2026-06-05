
## 何时使用本技能

当用户需要操作已接入的 MongoDB 数据源时使用，包括浏览数据库和集合、查看文档结构、查询数据等。

## 前置条件

- 已有数据源配置（config JSON），包含 uri、database
- 已安装 `mongosh`（MongoDB Shell）

## 配置示例

```json
{
  "uri": "mongodb://user:pass@192.168.1.100:27017/mydb?authSource=admin",
  "database": "mydb"
}
```

## 操作命令

### 列举数据库

```bash
mongosh "URI" --quiet --eval "db.adminCommand('listDatabases').databases.forEach(d => print(d.name + '\t' + d.sizeOnDisk))"
```

### 列举集合

```bash
mongosh "URI" --quiet --eval "db.getSiblingDB('DATABASE').getCollectionNames().forEach(c => print(c))"
```

### 查看集合信息

```bash
# 集合统计（文档数、大小、索引等）
mongosh "URI" --quiet --eval "printjson(db.getSiblingDB('DATABASE').collection_name.stats())"

# 查看索引
mongosh "URI" --quiet --eval "printjson(db.getSiblingDB('DATABASE').collection_name.getIndexes())"

# 文档数量
mongosh "URI" --quiet --eval "print(db.getSiblingDB('DATABASE').collection_name.countDocuments({}))"
```

### 查看文档结构（采样）

```bash
# 查看一条样例文档
mongosh "URI" --quiet --eval "printjson(db.getSiblingDB('DATABASE').collection_name.findOne())"

# 查看前 5 条
mongosh "URI" --quiet --eval "db.getSiblingDB('DATABASE').collection_name.find().limit(5).forEach(printjson)"
```

### 查询数据

```bash
# 条件查询
mongosh "URI" --quiet --eval "db.getSiblingDB('DATABASE').collection_name.find({status: 'active'}).limit(10).forEach(printjson)"

# 投影（只返回指定字段）
mongosh "URI" --quiet --eval "db.getSiblingDB('DATABASE').collection_name.find({}, {name: 1, email: 1}).limit(10).forEach(printjson)"

# 排序
mongosh "URI" --quiet --eval "db.getSiblingDB('DATABASE').collection_name.find().sort({created_at: -1}).limit(10).forEach(printjson)"

# 聚合
mongosh "URI" --quiet --eval "printjson(db.getSiblingDB('DATABASE').collection_name.aggregate([{\$group: {_id: '\$status', count: {\$sum: 1}}}]).toArray())"
```

### 导出数据

```bash
# 导出为 JSON
mongoexport --uri="URI" --db=DATABASE --collection=collection_name --out=output.json

# 导出为 CSV
mongoexport --uri="URI" --db=DATABASE --collection=collection_name --type=csv --fields=name,email,status --out=output.csv
```

### 连接参数说明

| 参数 | 说明 |
|------|------|
| `"URI"` | MongoDB 连接 URI |
| `--quiet` | 静默模式，不显示版本信息 |
| `--eval "JS"` | 执行 JavaScript 表达式 |
| `--authenticationDatabase` | 认证数据库（默认 admin） |
