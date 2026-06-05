
## 何时使用本技能

当用户需要操作已接入的 RabbitMQ 数据源时使用，包括：
- 浏览队列列表和详情
- 查看 Exchange 列表
- 预览队列中的消息（不消费）
- 查看队列详细信息

## 前置条件

- 已有数据源配置文件（config.json），包含 host、port、user、password、vhost 等连接信息
- RabbitMQ Management 插件已启用（默认管理端口 15672）
- 无需额外 Python 依赖（使用 urllib 标准库访问 Management HTTP API）

> 如需 AMQP 协议直连，推荐安装 [pika](https://github.com/pika/pika)：`pip install pika`

## 配置文件示例

```json
{
  "host": "192.168.1.100",
  "port": 15672,
  "user": "guest",
  "password": "guest",
  "vhost": "/"
}
```

## 脚本使用

### 列举队列

```bash
python .agent/skills/builtin/资源调度入口/scripts/rabbitmq/list_queues.py --config config.json
```

### 列举 Exchange

```bash
python .agent/skills/builtin/资源调度入口/scripts/rabbitmq/list_exchanges.py --config config.json
```

### 队列详情

```bash
python .agent/skills/builtin/资源调度入口/scripts/rabbitmq/queue_detail.py --config config.json --queue my-queue
```

### 预览消息

```bash
python .agent/skills/builtin/资源调度入口/scripts/rabbitmq/peek_messages.py --config config.json --queue my-queue
python .agent/skills/builtin/资源调度入口/scripts/rabbitmq/peek_messages.py --config config.json --queue my-queue --count 10
```

## 脚本列表

| 脚本 | 说明 | 主要参数 |
|------|------|----------|
| `.agent/skills/builtin/资源调度入口/scripts/rabbitmq/list_queues.py` | 列举所有队列（含消息数、消费者数） | `--config` |
| `.agent/skills/builtin/资源调度入口/scripts/rabbitmq/list_exchanges.py` | 列举所有 Exchange（含类型） | `--config` |
| `.agent/skills/builtin/资源调度入口/scripts/rabbitmq/queue_detail.py` | 查看队列详细信息 | `--config`, `--queue` |
| `.agent/skills/builtin/资源调度入口/scripts/rabbitmq/peek_messages.py` | 预览队列消息（不消费） | `--config`, `--queue`, `--count` |
