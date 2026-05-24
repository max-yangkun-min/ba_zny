---
name: blade-cli
description: >
  Blade CLI 用法手册：在沙盒里通过 `blade memory` 命令完成记忆的搜索、列举、读取、写入。
  当用户要求记住偏好/事实/角色心得、想召回旧记忆、问"我有哪些记忆/笔记/经验"、说"记住这个"、
  "忘记那个"、"查一下之前怎么处理的"、"看看 memory"、或任何与 memory / 记忆 / 召回 /
  忘记 / 偏好持久化相关的请求时，先读本 skill 了解命令，然后直接在 bash 里调用 `blade memory ...`。
  也覆盖 skill_comment（对某 skill 的使用心得）与 biz_role（业务角色记忆）的写入。
---

# Blade CLI

Blade Agent 的命令行工具，沙盒内可直接使用。环境变量 `BLADE_API_URL` 与
`BLADE_API_TOKEN` 由后端在会话启动时自动注入，**无需手动登录**。

## 何时该用

- 写入新记忆（用户偏好、事实、角色心得、skill 使用经验）
- 搜索/枚举/读取已有记忆
- **不要**用本 CLI 删除或修改旧记忆（v1 不支持，请在 Web 控制台操作）

## 命令一览

```
blade memory search <query>  [--scope ...] [--owner ...] [--topic ...] [--limit N]
blade memory list            [--scope ...] [--owner ...] [--topic ...] [--skill ...] [--limit N] [--offset N]
blade memory get <id>
blade memory write --content "..." [--type feedback|experience] [--scope ...] [--owner ...] [--topic ...] [--skill ...] [--reason "..."]
blade version
```

全局选项：

- `--json` 输出 JSON
- `--jq <expr>` 在 CLI 进程内对 JSON 结果应用 jq 表达式，**裁剪在进入对话上下文之前发生**
- `--api-url` / `--api-token` 覆盖环境变量（一般不需要）

## scope 怎么选

| scope          | 适用场景                                       | owner 默认                                |
|----------------|------------------------------------------------|-------------------------------------------|
| `user`         | 关于用户本身的偏好/事实                        | 当前用户 ID（不要手动传 --owner）         |
| `biz_role`     | 关于某业务角色的，比如"法务专员的工作流程"     | 必须显式传 `--owner solution:xxx/biz_role:yyy` |
| `skill_comment`| 对某 skill 的使用心得，配合 `--skill <name>`   | 自动 = skill 名                           |

## 写入示例（最高频）

```bash
# 用户偏好
blade memory write --scope user --type feedback \
  --content "用户偏好 Python 3.12 + UV 管理依赖" \
  --topic coding-style

# 业务角色心得
blade memory write --scope biz_role --type experience \
  --owner "solution:contract_review/biz_role:legal_specialist" \
  --content "法务在审合同时会优先核对违约金条款" \
  --topic workflow

# 对 skill 的使用心得
blade memory write --scope skill_comment --type experience \
  --skill helicone-debug \
  --content "Helicone Free plan 不支持 batch query，只能单条 GET" \
  --reason "调试时发现"
```

## 搜索 / 读取示例

```bash
blade memory search "Python 偏好" --scope user --limit 5
blade memory list --scope user --limit 20
blade memory get 42
```

## 用 --jq 节省 token

只关心字段时不要拉全部 JSON 进上下文。例：

```bash
# 不好：全 JSON 进对话（~800 token）
blade memory list --json

# 好：只取 topic（~30 token）
blade memory list --json --jq '.items[] | .topic' | sort -u

# 好：取 id + content
blade memory search "Python" --json --jq '.items[] | {id, content}'
```

## 错误码

| 退出码 | 含义       | 处理                                   |
|--------|------------|----------------------------------------|
| 0      | 成功       | -                                      |
| 2      | 参数错误   | 检查 flag 拼写、scope 取值是否合法     |
| 4      | 鉴权/配置错 | 检查 BLADE_API_URL / BLADE_API_TOKEN，沙盒内通常不会出现 |
| 5      | 服务器错   | 后端日志，必要时上报                   |
| 6      | 网络错     | 后端不可达，检查 URL 与网络            |

## 写入的判断指南

- 用户主动说"记住 X" → write
- 用户纠正智能体之前的输出 → write 一条 feedback，`type=feedback`
- 你（智能体）通过任务总结出了一条有复用价值的经验 → write 一条 experience，`type=experience`
- **不要**为每次平凡的对话写记忆，记忆应有"将来还会用到"的复用价值
- **不要**用本 CLI 修改/删除旧记忆，写入新记忆即可（旧记忆由用户在 Web 维护）
