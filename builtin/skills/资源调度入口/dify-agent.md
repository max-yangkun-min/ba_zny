
## 何时使用本技能

当用户需要与已接入的 Dify 智能体交互时使用，包括发送对话消息、管理会话、查看对话历史等。

## 前置条件

- 已有智能体配置（config JSON），包含 baseurl、app_api_key
- Dify 服务可访问，且目标应用为 Agent 或 Chatbot 类型

## 配置示例

```json
{
  "baseurl": "https://dify.example.com",
  "app_api_key": "app-xxxxxxxxxxxx",
  "app_name": "简历筛选助手"
}
```

## 操作说明

以下操作通过 Dify Chat API 完成。将 BASEURL 和 APP_API_KEY 替换为配置中的实际值。

### 发送对话消息（阻塞模式）

```bash
curl -s -X POST "${BASEURL}/v1/chat-messages" \
  -H "Authorization: Bearer ${APP_API_KEY}" \
  -H "Content-Type: application/json" \
  -d '{
    "inputs": {},
    "query": "你好，请介绍一下你的功能",
    "response_mode": "blocking",
    "conversation_id": "",
    "user": "skill-registry"
  }' | python3 -m json.tool
```

### 发送对话消息（流式模式）

```bash
curl -s -X POST "${BASEURL}/v1/chat-messages" \
  -H "Authorization: Bearer ${APP_API_KEY}" \
  -H "Content-Type: application/json" \
  -d '{
    "inputs": {},
    "query": "帮我分析这份数据",
    "response_mode": "streaming",
    "conversation_id": "",
    "user": "skill-registry"
  }'
```

流式响应格式为 SSE（Server-Sent Events），每行以 `data: ` 开头。

### 继续已有会话

```bash
# 使用上一次对话返回的 conversation_id 继续对话
# 注意：JSON body 用 jq 生成，避免单引号 here-string 不展开 ${CONVERSATION_ID}
BODY=$(jq -n --arg cid "$CONVERSATION_ID" '{
  inputs: {},
  query: "继续上面的话题",
  response_mode: "blocking",
  conversation_id: $cid,
  user: "skill-registry"
}')
curl -s -X POST "${BASEURL}/v1/chat-messages" \
  -H "Authorization: Bearer ${APP_API_KEY}" \
  -H "Content-Type: application/json" \
  -d "$BODY" | python3 -m json.tool
```

### 查看会话列表

```bash
curl -s -X GET "${BASEURL}/v1/conversations?user=skill-registry&limit=20" \
  -H "Authorization: Bearer ${APP_API_KEY}" | python3 -m json.tool
```

### 查看会话消息历史

```bash
curl -s -X GET "${BASEURL}/v1/messages?user=skill-registry&conversation_id=${CONVERSATION_ID}&limit=20" \
  -H "Authorization: Bearer ${APP_API_KEY}" | python3 -m json.tool
```

### 删除会话

```bash
curl -s -X DELETE "${BASEURL}/v1/conversations/${CONVERSATION_ID}" \
  -H "Authorization: Bearer ${APP_API_KEY}" \
  -H "Content-Type: application/json" \
  -d '{"user": "skill-registry"}' | python3 -m json.tool
```

### 获取应用参数信息

```bash
curl -s -X GET "${BASEURL}/v1/parameters?user=skill-registry" \
  -H "Authorization: Bearer ${APP_API_KEY}" | python3 -m json.tool
```

### API 参数说明

| 参数 | 说明 |
|------|------|
| `BASEURL` | Dify 服务地址 |
| `APP_API_KEY` | 应用 API 密钥（以 app- 开头） |
| `CONVERSATION_ID` | 会话 ID（首次对话传空字符串，后续使用返回值） |
| `response_mode` | 响应模式：`blocking`（阻塞）或 `streaming`（流式） |
| `inputs` | 应用预设变量（具体取决于应用配置） |
| `user` | 用户标识（用于区分不同用户的会话） |
