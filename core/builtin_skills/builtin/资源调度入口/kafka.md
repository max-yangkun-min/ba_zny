
## 何时使用本技能

当用户需要操作已接入的 Kafka 数据源时使用，包括：
- 浏览 Topic 列表
- 查看 Topic 详情（分区数、副本信息）
- 消费预览消息内容
- 查看消费组状态和偏移量

## 前置条件

- 已有数据源配置文件（config.json），包含 bootstrap_servers、group_id 等连接信息
- 已安装依赖：`pip install kafka-python`

> **推荐库**：[kafka-python](https://github.com/dpkp/kafka-python) — Kafka Python 客户端

## 配置文件示例

```json
{
  "bootstrap_servers": ["broker1:9092", "broker2:9092"],
  "group_id": "my-consumer-group",
  "security_protocol": "PLAINTEXT",
  "sasl_mechanism": null,
  "sasl_plain_username": null,
  "sasl_plain_password": null
}
```

如使用 SASL 认证，将 `security_protocol` 设为 `"SASL_PLAINTEXT"` 或 `"SASL_SSL"`，并填入 `sasl_mechanism`、`sasl_plain_username`、`sasl_plain_password`。

## 脚本使用

### 列举 Topic

```bash
python .agent/skills/builtin/资源调度入口/scripts/kafka/list_topics.py --config config.json
```

### Topic 详情

```bash
python .agent/skills/builtin/资源调度入口/scripts/kafka/describe_topic.py --config config.json --topic my-topic
```

### 消费消息

```bash
python .agent/skills/builtin/资源调度入口/scripts/kafka/consume_messages.py --config config.json --topic my-topic
python .agent/skills/builtin/资源调度入口/scripts/kafka/consume_messages.py --config config.json --topic my-topic --count 20 --from-beginning
```

### 消费组信息

```bash
python .agent/skills/builtin/资源调度入口/scripts/kafka/consumer_group_info.py --config config.json
python .agent/skills/builtin/资源调度入口/scripts/kafka/consumer_group_info.py --config config.json --group my-group
```

## 脚本列表

| 脚本 | 说明 | 主要参数 |
|------|------|----------|
| `.agent/skills/builtin/资源调度入口/scripts/kafka/list_topics.py` | 列举所有 Topic | `--config` |
| `.agent/skills/builtin/资源调度入口/scripts/kafka/describe_topic.py` | 查看 Topic 分区详情 | `--config`, `--topic` |
| `.agent/skills/builtin/资源调度入口/scripts/kafka/consume_messages.py` | 消费预览消息 | `--config`, `--topic`, `--count`, `--from-beginning` |
| `.agent/skills/builtin/资源调度入口/scripts/kafka/consumer_group_info.py` | 查看消费组偏移量 | `--config`, `--group` |
