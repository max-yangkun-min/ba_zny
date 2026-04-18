# 合作伙伴 Skill 直装协议

## 这是什么

当你已经把 Skill 内容准备好，不想再让系统去技能库里搜索时，可以通过一条 `installSkill` 消息，把整套 Skill 文件直接放进当前会话。

这适合两类场景：

- 你的业务页面把 Blade Agent 作为 iframe 嵌进去
- 你的业务卡片运行在 Blade Agent 的 iframe 里，希望反过来把 Skill 送给当前会话

这条协议的目标很直接：让用户留在当前流程里，就能立刻获得一项新能力。

## 用户会看到什么

- 新 Skill 会被安装到当前会话，下一轮对话就可以使用
- 如果你用同一个名字再次安装，系统会把旧版本整套替换成新版本，方便热更新
- 会话时间线里会留下“这里安装过一个 Skill”的痕迹，方便回看当时发生了什么

## 发送格式

```json
{
  "__bladeBridge": true,
  "direction": "host-to-agent",
  "action": "installSkill",
  "payload": {
    "name": "partner-demo____contract-review",
    "files": [
      {
        "path": "SKILL.md",
        "content": "---\nname: partner-demo____contract-review\n..."
      },
      {
        "path": "tools.py",
        "content": "from langchain_core.tools import tool\n..."
      },
      {
        "path": "docs/playbook.md",
        "content": "# 审查口径\n..."
      }
    ]
  }
}
```

## 命名规则

`payload.name` 必须匹配：

```text
^[a-z0-9-]+____[a-z0-9-]+$
```

可以理解成：

- 左边是你的机构或产品标识
- 中间固定四个下划线 `____`
- 右边是这项 Skill 的业务名称

例如：

- `partner-demo____contract-review`
- `acme-legal____clause-checker`

不要使用空格、大写字母或随意的目录名。统一命名能避免不同合作方互相覆盖。

## 文件要求

`payload.files` 是一个文件列表，每一项都包含：

- `path`：文件在 Skill 目录内的相对路径
- `content`：这个文件的完整文本内容

最低要求：

- 文件列表不能为空
- 必须包含一份 `SKILL.md`

常见文件可以包括：

- `SKILL.md`
- `tools.py`
- `docs/*.md`
- `scripts/*`

如果你要表达的是一整套业务能力，建议把说明文档、工具定义和补充资料一起发过去，而不是只发一个 `SKILL.md`。

## 覆盖规则

同名安装不是“增量追加”，而是“整套替换”：

1. 先把这次传入的文件写入一个临时目录
2. 全部写入成功后，才一次性把旧目录替换成新目录
3. 如果中途遇到任何错误（例如两个文件的路径互相冲突），临时目录会被清理，**旧 Skill 完整保留**

这意味着：

- 每次发送时都应该带上当前版本需要保留的全部文件
- 一次请求里不要出现互相冲突的路径，例如不要同时传 `a` 和 `a/b.txt`
- 你不会出现“升到一半卡住”的状态，要么整套是新的、要么整套是旧的

## 对 agent 的意义

从 agent 视角，这条协议意味着：

- 不需要先去技能库搜索
- 不需要猜测用户应该安装哪一个 Skill
- 可以把合作伙伴提供的 Skill 当作当前会话的一部分立即使用

如果你正在编写一段引导文案，可以直接告诉用户：

“你可以从合作伙伴页面把 Skill 直接安装到当前会话，安装后下一轮对话即可生效。”

## 典型接入方式

### 场景一：宿主页面推送

你的业务页面持有 Blade Agent iframe 引用，由宿主页面发送消息：

```html
<script>
  iframe.contentWindow.postMessage(
    {
      __bladeBridge: true,
      direction: "host-to-agent",
      action: "installSkill",
      payload: {
        name: "partner-demo____contract-review",
        files: [
          { path: "SKILL.md", content: skillMarkdown },
          { path: "tools.py", content: toolsPy },
        ],
      },
    },
    "*",
  )
<\/script>
```

### 场景二：内嵌卡片反向推送

如果你的页面本身运行在 Blade Agent 的 iframe 里，也可以直接向父页面发送同样的消息：

```html
<script>
  window.parent.postMessage(
    {
      __bladeBridge: true,
      direction: "host-to-agent",
      action: "installSkill",
      payload: {
        name: "partner-demo____contract-review",
        files: [
          { path: "SKILL.md", content: skillMarkdown },
          { path: "tools.py", content: toolsPy },
        ],
      },
    },
    "*",
  )
<\/script>
```

## 失败时怎么理解

以下情况会被拒绝：

- 名称不符合 `机构____技能` 规则
- 没有提供 `SKILL.md`
- 文件路径不合法（绝对路径、`..`、指向符号链接等）
- 同一次请求里的路径互相冲突（例如既有 `a` 又有 `a/b.txt`）

后端会返回 `422`。前端不会弹出额外确认，也不会打断当前对话流程，所以你应该在自己的页面里对发出的内容负责。

另外注意：相比 `addContext` / `appendInput` / `sendMessage`，`installSkill` 的信封校验更严格，前端只接受：

- 规范的 `__bladeBridge` 信封（不接受 legacy `__resourceBridge`）
- 显式带 `direction: "host-to-agent"`

两条之一不满足，消息会被悄悄忽略。如果你把示例信封原样复制过去，通常不需要额外做什么。

## 推荐做法

- 用稳定的机构前缀，避免后续改名
- 每次发送都带完整文件集，别依赖旧版本残留
- `SKILL.md` 用业务语言写清适用场景，方便 agent 真正用起来
- 如果 Skill 会调用外部系统，先把接入前提写进文档，再交给用户触发
