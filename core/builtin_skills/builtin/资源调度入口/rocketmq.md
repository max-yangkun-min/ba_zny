
## 何时使用本技能

当用户需要操作已接入的 RocketMQ 数据源时使用，包括：
- 浏览 Topic 列表
- 查看 Topic 状态（分区偏移量）
- 查看消费组消费进度
- 按偏移量查询消息

## 前置条件

- 已有数据源配置文件（config.json），包含 namesrv_addr、group_id 等连接信息
- `mqadmin` CLI 工具必须已安装并在 PATH 中可用（随 RocketMQ 发行版附带）
- 无需额外 Python 依赖（通过 subprocess 调用 mqadmin）

## 配置文件示例

```json
{
  "namesrv_addr": "192.168.1.100:9876",
  "group_id": "my-consumer-group",
  "access_key": null,
  "secret_key": null
}
```

如配置了 `access_key` 和 `secret_key`，脚本会自动设置相应的环境变量。

## 脚本使用

### 列举 Topic

```bash
python .agent/skills/builtin/资源调度入口/scripts/rocketmq/list_topics.py --config config.json
```

### Topic 状态

```bash
python .agent/skills/builtin/资源调度入口/scripts/rocketmq/topic_status.py --config config.json --topic my-topic
```

### 消费组消费进度

```bash
python .agent/skills/builtin/资源调度入口/scripts/rocketmq/consumer_progress.py --config config.json
python .agent/skills/builtin/资源调度入口/scripts/rocketmq/consumer_progress.py --config config.json --group my-group
```

### 按偏移量查询消息

```bash
python .agent/skills/builtin/资源调度入口/scripts/rocketmq/query_message.py --config config.json --topic my-topic
python .agent/skills/builtin/资源调度入口/scripts/rocketmq/query_message.py --config config.json --topic my-topic --partition 0 --offset 100
```

## 脚本列表

| 脚本 | 说明 | 主要参数 |
|------|------|----------|
| `.agent/skills/builtin/资源调度入口/scripts/rocketmq/list_topics.py` | 列举所有 Topic | `--config` |
| `.agent/skills/builtin/资源调度入口/scripts/rocketmq/topic_status.py` | 查看 Topic 状态 | `--config`, `--topic` |
| `.agent/skills/builtin/资源调度入口/scripts/rocketmq/consumer_progress.py` | 查看消费组消费进度 | `--config`, `--group` |
| `.agent/skills/builtin/资源调度入口/scripts/rocketmq/query_message.py` | 按偏移量查询消息 | `--config`, `--topic`, `--partition`, `--offset` |
