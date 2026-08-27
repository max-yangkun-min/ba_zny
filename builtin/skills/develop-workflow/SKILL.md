---
blade_builtin: true
name: develop-workflow
description: 当用户要求创建、修改或发布一个"工作流"(多步编排:调研→生成→并行评审这类固定流程)时使用。通过对话把需求整理成结构化 flow.json 并一键发布到 Blade Hub 个人空间,发布后用户在 / 菜单即可触发。仅仅"运行"某个已有工作流时不要触发本技能。
---

# develop-workflow —— 对话式创建工作流

用户描述一个多步流程,你把它整理成**结构化工作流(DSL)**并发布。发布后它出现在
Blade Hub「工作流」市场(用户个人空间)与会话 `/` 菜单,点击即可运行;Hub 详情页
还会自动渲染流程图、支持可视化编辑。

## 心智模型

- 工作流 = **确定性的多步编排**,每一步要么派一个子智能体(带提示词、可绑 skill),
  要么直接跑一条 shell 命令(不经 LLM,零成本)。步骤间用 `{{步骤id}}` 传递输出。
- 你只负责产出 flow.json;校验与编译(生成可执行脚本)由 Hub 完成。
- 适合固化的流程才做成工作流;一次性任务直接做,不要包装。

## flow.json Schema(v1)

```json
{
  "version": 1,
  "inputs": [
    { "name": "topic", "description": "调研主题", "required": true },
    { "name": "lang", "description": "输出语言", "default": "中文" }
  ],
  "steps": [
    { "id": "s1", "type": "command", "description": "探测", "command": "ls -la" },
    { "id": "s2", "type": "agent", "description": "分析",
      "prompt": "根据 {{s1}} 总结工作区(只返回总结)", "skill": "" },
    { "id": "s3", "type": "parallel", "description": "双视角评审", "branches": [
      [{ "id": "r1", "type": "agent", "prompt": "从 A 角度点评 {{s2}}" }],
      [{ "id": "r2", "type": "agent", "prompt": "从 B 角度点评 {{s2}}" }]
    ]},
    { "id": "s4", "type": "choice", "description": "有测试就跑",
      "command": "test -d tests",
      "then": [{ "id": "t1", "type": "command", "command": "pytest -q" }],
      "else": [] }
  ],
  "result": "结论:{{s2}}\n评审:{{s3}}"
}
```

规则:
- `id` 唯一,ASCII(字母/下划线开头);`{{id}}` 只能引用**之前**步骤的输出。
- `agent` 必填 `prompt`;提示词要写明"只返回 XXX",子智能体的返回就是该步输出。
  可选 `skill` 绑定技能(如 `plugin-demo/demo-greet`),其方法论会注入该子智能体。
- `command` 必填 `command`,在会话沙盒里执行,stdout 即输出——确定性步骤
  (取时间、列文件、调 CLI)用它,别浪费一次 LLM 调用。
- `parallel` 需要 2~8 个 `branches`,每分支是步骤数组(内部串行);并行组自身的
  输出 = 各分支末步输出拼接。
- `choice` 是条件分支:条件**二选一**——`command`(exit 0 = 走 then,确定性判断
  优先用它)或 `prompt`(智能体判断是非题,编译时自动追加「只回答 yes 或 no」)。
  `then` 必填非空,`else` 可省/可空;choice 自身的输出 = 实际执行分支的末步输出。
  可选 `"else_stop": true`:否 → **直接结束整个流程**(不再走后续步骤),此时不得给
  `else`;配 `"else_output": "模板"` 可定制终止输出(支持 `{{id}}`)。
- **parallel/choice 的分支里只能放 agent/command,不可再嵌套 parallel/choice。**
- `result` 可选:最终输出模板;缺省 = 最后一步的输出。
- 顶层 `inputs` 可选:声明**运行时输入参数**(≤16 个)。`name` 规则同步骤 id(小写字母
  开头,字母/数字/下划线),且与步骤 id 同一命名空间——**不得重名**。每项可带
  `description`(给调用方看)、`required: true`(未提供且无 `default` 时运行直接报错
  让调用方补齐)、`default`(默认值)。任何 prompt/command/result 里用 `{{name}}`
  引用参数值。用户流程里有"每次运行会变的输入"(语言/主题/目标路径等)就声明成
  inputs,不要写死在提示词里——运行时智能体会把用户要求映射进参数。

## 发布(整理好 flow.json 之后)

把 flow 通过平台 API 发布(服务端代理到 Hub,自动校验+编译;同名自动覆盖=迭代):

```bash
curl -sS -X POST "$BLADE_API_URL/api/workflows:publish" \
  -H "Authorization: Bearer $BLADE_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d @- <<'JSON'
{
  "name": "my-flow",
  "description": "一句话描述(会显示在市场卡片上)",
  "flow": { "version": 1, "steps": [ ... ] }
}
JSON
```

- 返回 `{"name": "my-flow", "installed": true, "url": "..."}` 即成功;发布即安装,
  用户下一轮对话起就能在 `/` 菜单里选到它(名字只能小写字母/数字/-/_)。
- 若返回 `"installed": false`(发布成功但自动安装失败,响应会带 `message`),要如实
  告诉用户:工作流已发布但还没安装,需去 Hub 详情页手动安装后才能运行,不要说"已就绪"。
- 422 会带具体校验错误(哪个步骤缺什么、引用了哪个不存在的 id),照着改 flow 再发。
- 发布成功后告诉用户:已上架,`/` 菜单或 Hub「工作流」页可见;Hub 详情页有
  流程图,也能继续可视化编辑。

## 流程建议

1. 只问业务问题:要做成哪几步?步骤之间的先后/依赖?每步想要什么结果?
   **不要**让用户回答实现问题(哪步用 AI、哪步是命令、哪些并行)——这些由你
   根据步骤性质自行推断:固定的取数/转换/落盘用 command,需要理解与生成的用
   agent,互不依赖的步骤并行。
2. 先把 steps 列成中文清单让用户过目(一步一行,写业务含义不写执行机制),
   确认后再写 flow.json。
3. 发布,把 id 和入口告诉用户。用户要改时:改 flow.json 重新发布(自动覆盖)。
