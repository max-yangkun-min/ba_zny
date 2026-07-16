Blade Agent 的命令行工具，沙盒内可直接使用。环境变量 `BLADE_API_URL`、
`BLADE_API_TOKEN` 与 `BLADE_SESSION_ID` 由后端在会话启动时自动注入，**无需手动登录**。

## 何时该用

### blade hub
- 本地 `<available_skills>` 没有合适能力，需要搜索 Blade Hub
- 搜索结果未安装时，用 `blade hub skill install <skill-id>` 自动安装到当前账号
- 已安装的 Hub Skill 用 `blade hub skill use <skill-id>` 加载到当前会话
- Solution、Skill、应用模板的远端发布与获取都在这个命令组

### blade memory
- 写入新记忆（用户偏好、事实、角色心得、skill 使用经验）
- 搜索/枚举/读取已有记忆
- **不要**用本 CLI 删除或修改旧记忆（v1 不支持，请在 Web 控制台操作）

### blade session
- 用户提到"上次"、"之前做的"、"昨天"、"历史任务"等跨会话信息
- 需要复用其他会话里已生成的文件（把历史文件拷到当前工作目录）
- 不知道文件在哪个会话里，需要按文件名或关键词搜索

### blade file
- `Read` 提示文件较大，需要先了解结构再查询
- 使用 `inspect` 识别 JSON/YAML/TOML/CSV/TSV/JSONL/文本并查看有限样例
- 使用 `query --keywords` 定位任意文本中的精确内容
- 使用 `query --filter` 查询 JSON/YAML/TOML，或 `query --sql` 查询 CSV/TSV/JSONL
- “哪些、列出、比较”类问题应在一次 JQ/SQL 中完成过滤和必要字段投影
- 查询返回 `result_file` 时，对派生文件做一次整体字段投影；不要按数组索引或数据行逐条读取
- 文件命令直接读取当前工作区，不依赖后端 API 或登录信息

### blade bg
- 查看当前会话后台任务列表、状态和日志
- BgBash 启动后，先用 `blade bg list --json` 获取任务 ID（如 `BG01`）
- **不要**默认执行 `cat .agent/bg_tasks/...`

### blade deploy
- 应用开发完成、用户要把应用正式上线 / 长期访问 / 分享
- 仅在「应用开发」类场景使用

## 使用注意

### Skill 注意事项
- 本地 Skill 已在系统提示词中列出，直接读取 path；不要用 CLI 搜索或加载
- Hub 搜索会标明安装状态，已安装结果优先；未安装时先说明自动安装机制，再 install → use
- `blade hub skill use` 会返回本地 SKILL.md 路径；代码型 Skill 还会注册 `mcp2cli @<alias>`
- Skill 工具统一通过 mcp2cli 调用，不存在 `blade skill run`
- 技能正文里的 `[[子技能名]]` 引用表示该子技能也需要读取
- 对技能的使用心得用 `blade memory write --scope skill_comment --skill <技能名>` 记录

### memory scope 怎么选

| scope          | 适用场景                                       | owner 默认                                |
|----------------|------------------------------------------------|-------------------------------------------|
| `user`         | 关于用户本身的偏好/事实                        | 当前用户 ID（不要手动传 --owner）         |
| `biz_role`     | 关于某业务角色的，比如"法务专员的工作流程"     | 必须显式传 `--owner solution:xxx/biz_role:yyy` |
| `skill_comment`| 对某 skill 的使用心得，配合 `--skill <name>`   | 自动 = skill 名                           |

### bg 注意事项
- CLI 不做日志总结，也不做失败原因分析；你根据 JSON 和日志判断
- `pid` / `pgid` 默认返回，便于 `ps`、`lsof`、`kill` 排查
- 不要默认直接读取 `.agent/bg_tasks`、`combined.log`、`status.json`、`exitcode`

### file 注意事项
- 先 `blade file inspect <path>`，再选择一种查询方式；不要反复分页读取完整大文件
- `--keywords` 是区分大小写的精确字面量，可重复传入，不是正则表达式
- 表格 SQL 的表名固定为 `data`，只允许一条 `SELECT` / `WITH` 查询
- 使用字段投影、筛选、聚合和 `LIMIT` 缩小结果，不要 `SELECT *` 返回整表
- 查询成功但无法直接内联时会返回 `result_file`；对该文件用一次 JQ/SQL 整体投影所需字段，不要逐项读取
- `--filter` 是文件查询表达式；全局 `--jq` 只裁剪 CLI 最终 JSON 输出，两者含义不同

### deploy 注意事项
- 发布容器只运行一条 `start` 命令：前端要先构建静态产物（不要用 dev server）
- 默认打包 `blade-app.yaml` 所在目录（含已装依赖）；只发布部分文件可加 `include`
- 再次 `blade deploy` 即更新线上版本（同名应用自动重新部署，保留端口和持久化数据）
- 同一会话可部署多个不同名应用，各自独立运行
- 部署成功后可用 `blade deploy logs` 查看运行日志排查问题

## 用 --jq 节省 token

只关心字段时不要拉全部 JSON 进上下文：

    # 不好（~800 token）
    blade memory list --json

    # 好（~30 token）
    blade memory list --json --jq '.items[] | .topic' | sort -u

    # 好：session search 只取 id + intent
    blade session search "PPT" --json --jq '.items[] | {id: .id[:8], intent}'

## 错误码

| 退出码 | 含义       | 处理                                   |
|--------|------------|----------------------------------------|
| 0      | 成功       | -                                      |
| 2      | 参数错误   | 检查 flag 拼写、日期格式（YYYY-MM-DD） |
| 4      | 鉴权/配置错 | 检查 BLADE_API_URL / BLADE_API_TOKEN   |
| 5      | 服务器错   | 后端日志，必要时上报                   |
| 6      | 网络错     | 后端不可达，检查 URL 与网络            |

## 写入记忆的判断指南

- 用户主动说"记住 X" → write
- 用户纠正智能体之前的输出 → write，`type=feedback`
- 智能体总结出有复用价值的经验 → write，`type=experience`
- **不要**为每次平凡的对话写记忆
- **不要**用本 CLI 修改/删除旧记忆
