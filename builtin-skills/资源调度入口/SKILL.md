---
blade_builtin: true
name: 资源调度入口
description: 用户提到"操作 / 查询 / 使用"已配置的数据源、工具、知识库、智能体时，先用本 skill 通过 blade resource CLI 查清楚资源信息，再按映射表读取本目录下对应的子文档执行
summary: 已配置资源的统一入口 —— 找资源 → 拿配置 → 读对应子文档操作
---

## 何时使用本技能

凡是用户提到对**已经配置好的资源**做操作，都走本 skill。例子：

- "查一下 prod-mysql 里 orders 表的最新 10 条"
- "把这段会议录音转成文字"（asr）
- "调一下 jira-api 拿我名下的工单"（tool/http）
- "在 product-docs 知识库里搜下 '退款政策'"（knowledgebase）
- "让 resume-screener 帮我筛一下这份简历"（agent）

**核心信号**：用户用了**资源名**（如 prod-mysql / jira-api / product-docs / resume-screener），或者用了"我的 XX 数据源 / 知识库 / 智能体"这种指代。

> 不适用：用户从零开始问"怎么连 MySQL"——那是配置类问题，让他去前端 `/data-sources/register`，不走本 skill。

## 前置条件

- 沙盒里 `blade` CLI 可用（`which blade` 能找到）
- `BLADE_API_URL`、`BLADE_API_TOKEN` 由沙盒自动注入

## 标准 4 步流程

### 第 1 步：找资源 ID

用户说了名字（如 `prod-mysql`）但没说 id：

```bash
blade resource list --owner me --json --jq '.items[] | select(.name=="prod-mysql") | .id'
```

不知道用户指的是哪个，列同 type 全部供参考：

```bash
blade resource list --type datasource          # 肉眼好挑
```

> **`--type` 取值固定四个**：`datasource | tool | knowledgebase | agent`
> （`knowledgebase` 无下划线，跟前端模板对齐）

### 第 2 步：取明文配置

拿到 id 后，**用 `--reveal --json`** 拉完整 config：

```bash
blade resource get <id> --reveal --json
```

只要单字段：

```bash
blade resource get <id> --json --jq '.config.host'              # 非密字段，不需要 --reveal
blade resource get <id> --reveal --json --jq '.config.password' # 密字段才 --reveal
```

### 第 3 步：按 `type/subtype/driver` 查映射表，定位本目录子文档

| type | subtype | driver | 读这个子文档 |
|------|---------|--------|------------|
| `datasource` | `db` | `mysql` | `mysql.md` |
| `datasource` | `db` | `postgresql` | `postgresql.md` |
| `datasource` | `db` | `clickhouse` | `clickhouse.md` |
| `datasource` | `db` | `doris` | `doris.md` |
| `datasource` | `db` | `hive` | `hive.md` |
| `datasource` | `db` | `mongodb` | `mongodb.md` |
| `datasource` | `db` | `redis` | `redis.md` |
| `datasource` | `db` | `elasticsearch` | `elasticsearch.md` |
| `datasource` | `file` | `s3` | `s3.md` |
| `datasource` | `file` | `ftp` | `ftp.md` |
| `datasource` | `file` | `hdfs` | `hdfs.md` |
| `datasource` | `file` | `local` | `local.md` |
| `datasource` | `email` | `imap` | `imap.md` |
| `datasource` | `email` | `pop3` | `pop3.md` |
| `datasource` | `mq` | `kafka` | `kafka.md` |
| `datasource` | `mq` | `rabbitmq` | `rabbitmq.md` |
| `datasource` | `mq` | `rocketmq` | `rocketmq.md` |
| `knowledgebase` | `dify` | — | `dify-kb.md` |
| `agent` | `dify` | — | `dify-agent.md` |
| `tool` | `http` | — | 直接执行（见下方 "Tool 类直接执行"） |
| `tool` | `mcp` | — | 直接执行（见下方 "Tool 类直接执行"） |

**两个特殊场景**（不依赖 `blade resource get`，按用户上下文直接触发）：

| 场景 | 读这个子文档 |
|------|------------|
| 用户给了一段音频文件要转文字 | `asr.md` |
| 用户问到监控指标 / Prometheus 时序数据 | `prometheus.md` |

### 第 4 步：按子文档里的命令模板，把 config 填进去执行

每个子文档给出了**该 driver 的命令模板**，里面用 `HOST` / `PORT` / `USER` / `PASSWORD` / `DATABASE` 等占位符。把第 2 步拿到的 config 字段值填进去即可。

#### 完整示例：用 prod-mysql 跑一条查询

```bash
# ① 找 id
ID=$(blade resource list --type datasource --json --jq '.items[] | select(.name=="prod-mysql") | .id')

# ② 拿明文 config 字段——按字段单独 substitute，避免 eval 跑用户控制
# 的字符串（password / token 含 `;` `$(...)` 等元字符时会被 shell 解析）
HOST=$(blade resource get $ID --json --jq '.config.host')
PORT=$(blade resource get $ID --json --jq '.config.port')
USER=$(blade resource get $ID --json --jq '.config.user')
DB=$(blade resource get $ID --json --jq '.config.database')
PASSWORD=$(blade resource get $ID --reveal --json --jq '.config.password')

# ③ 看 type=datasource subtype=db driver=mysql → 读 mysql.md
# ④ 按 mysql.md 给的模板执行（变量统一加 "$..." 引号防再次 splitting）
mysql -h "$HOST" -P "$PORT" -u "$USER" -p"$PASSWORD" "$DB" \
  -e "SELECT * FROM orders LIMIT 10;"
```

> **不要用 `eval $(blade ... --jq '"K=\(.config.x); ..."')` 这种姿势**——只要某个字段值含 shell 元字符（`;` `&&` `` ` ``` `$(...)`）就会被 shell 解析甚至执行任意命令。按字段单独 substitute + 始终给 `"$VAR"` 加引号是安全姿势。

## Tool 类直接执行（不需要单独子文档）

`tool` 类没有专门子文档——它本身就是"调一下某个 HTTP / MCP 服务"，命令模板足够通用，放这里：

### tool/http（OpenAPI / 普通 HTTP 接口）

config 长这样：

```json
{
  "endpoint": "https://jira.local/api/issues",
  "method": "GET",
  "headers": {"Authorization": "Bearer xxx"},
  "api_token": "sk-xxx"
}
```

执行：

```bash
ENDPOINT=$(blade resource get $ID --json --jq '.config.endpoint')
METHOD=$(blade resource get $ID --json --jq '.config.method // "GET"')
TOKEN=$(blade resource get $ID --reveal --json --jq '.config.api_token')

curl -sS -X "$METHOD" "$ENDPOINT" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json"
```

### tool/mcp

config 长这样：

```json
{
  "endpoint": "http://mcp.local:8080",
  "transport": "streamable_http"
}
```

通过沙盒里安装的 MCP client（如 `mcp-cli`）调用：

```bash
ENDPOINT=$(blade resource get $ID --json --jq '.config.endpoint')
mcp-cli --url "$ENDPOINT" list-tools
mcp-cli --url "$ENDPOINT" call <tool-name> --args '{...}'
```

## 安全：什么时候用 `--reveal`

| 场景 | 写法 |
|------|-----|
| 程序化执行（要拿 secret 跑命令） | `get <id> --reveal --json --jq '.config.<field>'` |
| 只看非密字段（host / port / endpoint） | `get <id> --json --jq '.config.<field>'` —— **不带** `--reveal` |
| 给用户回显 config 概况 | `get <id>`（默认文本，secret 自动遮成 `***`） |

**默认就别 `--reveal`**，只有第 4 步要真执行命令时才用。这样普通"看一眼配置"不会把密码拉进 context。

## 常见错误

- **找不到资源**：`list --json --jq '... | select(.name=="xxx") | .id'` 返回空 → 让用户去 `/data-sources` 检查名字拼写，或 `list --type datasource` 让用户挑。
- **`--reveal` 不输出明文**：检查 `is_owner=false`——非 owner 拿不到 secrets。匿名模式下所有 `owner=null` 的资源都算 owner，正常能拿到。
- **`tool/http` 调用 401/403**：通常是 `api_token` 字段的 HTTP header 名不对应。常见兜底是 `Authorization: Bearer <token>` 或 `X-API-Key: <token>`。

## 本 skill 包含的全部子文档

```
mysql.md      postgresql.md  clickhouse.md  doris.md       hive.md
mongodb.md    redis.md       elasticsearch.md
s3.md         ftp.md         hdfs.md        local.md
imap.md       pop3.md
kafka.md      rabbitmq.md    rocketmq.md
dify-kb.md    dify-agent.md
asr.md        prometheus.md
```

每个子文档都是自包含的：给定 config，按里面的命令模板填值就能执行。不需要额外加载 srd 的同名 skill。
