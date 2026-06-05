
## 何时使用本技能

当用户需要操作已接入的 Dify 知识库时使用，包括查看数据集列表、上传文档、查询知识库内容等。

## 前置条件

- 已有知识库配置（config JSON），包含 baseurl、apikey、kg_name
- Dify 服务可访问

## 配置示例

```json
{
  "baseurl": "https://dify.example.com",
  "apikey": "dataset-xxxxxxxxxxxx",
  "kg_name": "product-docs"
}
```

## 操作说明

以下操作通过 Dify Dataset API 完成。将 BASEURL 和 APIKEY 替换为配置中的实际值。

### 查看数据集列表

```bash
curl -s -X GET "${BASEURL}/v1/datasets?page=1&limit=20" \
  -H "Authorization: Bearer ${APIKEY}" | python3 -m json.tool
```

### 创建数据集

```bash
curl -s -X POST "${BASEURL}/v1/datasets" \
  -H "Authorization: Bearer ${APIKEY}" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "新知识库",
    "permission": "only_me"
  }' | python3 -m json.tool
```

### 上传文档到知识库

```bash
# 需要先获取数据集 ID（通过查看数据集列表获取）
curl -s -X POST "${BASEURL}/v1/datasets/${DATASET_ID}/document/create_by_file" \
  -H "Authorization: Bearer ${APIKEY}" \
  -F "file=@/path/to/document.pdf" \
  -F 'data={"indexing_technique":"high_quality","process_rule":{"mode":"automatic"}}' \
  | python3 -m json.tool
```

### 通过文本创建文档

```bash
curl -s -X POST "${BASEURL}/v1/datasets/${DATASET_ID}/document/create_by_text" \
  -H "Authorization: Bearer ${APIKEY}" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "文档标题",
    "text": "文档内容...",
    "indexing_technique": "high_quality",
    "process_rule": {"mode": "automatic"}
  }' | python3 -m json.tool
```

### 查看文档列表

```bash
curl -s -X GET "${BASEURL}/v1/datasets/${DATASET_ID}/documents?page=1&limit=20" \
  -H "Authorization: Bearer ${APIKEY}" | python3 -m json.tool
```

### 删除文档

```bash
curl -s -X DELETE "${BASEURL}/v1/datasets/${DATASET_ID}/documents/${DOCUMENT_ID}" \
  -H "Authorization: Bearer ${APIKEY}" | python3 -m json.tool
```

### 查询知识库（检索测试）

```bash
curl -s -X POST "${BASEURL}/v1/datasets/${DATASET_ID}/retrieve" \
  -H "Authorization: Bearer ${APIKEY}" \
  -H "Content-Type: application/json" \
  -d '{
    "query": "搜索关键词",
    "retrieve_strategy": "semantic_search",
    "top_k": 5
  }' | python3 -m json.tool
```

### API 参数说明

| 参数 | 说明 |
|------|------|
| `BASEURL` | Dify 服务地址 |
| `APIKEY` | 数据集 API 密钥（以 dataset- 开头） |
| `DATASET_ID` | 数据集 ID（通过列表接口获取） |
| `DOCUMENT_ID` | 文档 ID（通过文档列表接口获取） |
| `indexing_technique` | 索引方式：`high_quality`（推荐）或 `economy` |
| `process_rule.mode` | 分段规则：`automatic`（自动）或 `custom` |
