# 内嵌方案的应用界面：`ui.json`（solution_dev_guide 子文档）

> 本文是 `solution_dev_guide` 技能的 **embedded 专项子文档**。只讲 **embedded 类型 + `layout_type: solution-app`** 时怎么写 `ui.json`；通用部分（目录、solution.yaml、role.yaml、发布流程）见主 `SKILL.md`。

## 0. embedded 的界面怎么选：默认 `solution-app`

embedded 方案有两种「带展示」的界面，**做正式方案默认用 `solution-app`（展示体验最好）**：

| 布局 | 长什么样 | 适合 | 需不需要 ui.json |
|---|---|---|:--:|
| **`solution-app`（默认推荐）** | 应用式三段：项目列表 + 创建表单 + 对话工作区；可配品牌、列表卡片统计、上传表单 | 正式、要反复用的业务方案；结构化、完整、专业 | 需要 |
| `chat-preview` | 左对话 + 右预览：智能体边聊边把结果生成成文件（报告 / 网页 / 表格），用户在右侧预览看 | 轻量、就出一份可预览文档、界面固定 | 不需要 |

- **区别**：`chat-preview` 只是「对话 + 单份文件预览」，轻、快、界面固定；`solution-app` 是「完整应用界面（列表 / 创建 / 工作区）」，更结构化、展示体验更好，是正式方案的首选。
- **默认选 `solution-app`**；只有方案很轻、本质就是「边聊边出一份可预览文档」时才用 `chat-preview`。纯对话（无展示需求）用 `default` / `chat-only`。

## 1. 什么时候需要 ui.json

- `type: embedded` 且 `layout_type: solution-app` 时**才**读 `ui.json`。
- `layout_type: default`/`chat-only`/`chat-preview` 等**不需要** `ui.json`（纯对话/预览，平台直接渲染）。
- `solution-app` 是「应用式」布局：**项目列表页 + 创建表单页 + 对话工作区**三段式（智能标书 smart_bid 就是它）。`ui.json` 只描述这套界面的可配置项，平台负责渲染，你不写前端代码。

**完全不写** `ui.json` 时平台用兜底配置渲染（不会白屏）。但**写了却不完整**（例如只有 `branding`，缺 `list` 或 `create`）反而会让列表/创建页在读取 `list.title`、`create.title` 等字段时崩溃——平台一旦发现 `branding` 就用你给的整份配置、不再兜底。所以要么干脆不写 `ui.json`，要么 `branding` / `list` / `create` 三块**全部写全**，不要只写一半。

## 2. 三大块：`branding` / `list` / `create`

```jsonc
{
  "branding": { … },   // 应用品牌：名字、图标
  "list":     { … },   // 项目列表页：标题、新建按钮、卡片样式
  "create":   { … }    // 创建表单页：标题、表单分段与字段
}
```

### 2.1 `branding` —— 品牌

| 字段 | 必需 | 说明 |
|------|:--:|------|
| `name` | ✔ | 应用名 |
| `subtitle` | | 副标题 |
| `icon_text` | ✔ | 文字图标（无 logo 时显示，如「标」） |
| `icon_gradient` | | 图标渐变（Tailwind class，如 `from-blue-500 to-indigo-600`） |

### 2.2 `list` —— 项目列表页

| 字段 | 说明 |
|------|------|
| `title` | 列表页标题（如「标书项目」） |
| `create_button` | 新建按钮文案 |
| `card` | 可选，列表卡片样式，见下 |

`card` 里 `subtitle` 和 `stats[].value` 用 **JSONPath** 从会话状态取值（见 §3）：

```jsonc
"card": {
  "subtitle": "$.meta.buyer",                 // JSONPath，取自会话 state.meta
  "stats": [
    { "label": "已填字段", "value": "$.meta.filled" },
    { "label": "待确认", "value": "$.meta.pending", "color": "amber" }
  ]
}
```
`color` 可选（如 `amber`），用于突出该指标。

### 2.3 `create` —— 创建表单页

| 字段 | 说明 |
|------|------|
| `title` | 表单页标题 |
| `description` | 可选，表单说明 |
| `submit_button` | 提交按钮文案 |
| `sections` | 表单分段列表，每段 `{ id, title, description?, fields[] }` |

**字段类型（`fields[].kind`）**，目前两种：

- `textarea`：`{ id, kind: "textarea", label, placeholder? }`
- `file-upload`：`{ id, kind: "file-upload", accept?: string[], categories?: [{ label, description, color }] }`
  - `accept`：接受的后缀，如 `[".docx", ".pdf", ".jpg"]`
  - `categories`：上传分类提示（引导用户按类放文件）

## 3. 卡片数据从哪来：会话状态 `state.meta`

列表卡片的 `subtitle` / `stats[].value` 用 JSONPath 取会话状态里的 `meta`。这个状态由**方案自己的技能/智能体写入**会话文件 `.ui/state.json`（结构对应 `SolutionAppState`，含 `pipeline` 步骤与 `meta` 键值）。

也就是说：`ui.json` 声明「卡片上显示 `$.meta.buyer`」，你的角色技能在处理过程中把 `buyer`、`filled`、`pending` 等写进 `.ui/state.json` 的 `meta`，卡片就有数据了。JSONPath 指向不存在的键时显示空，不报错。

## 4. 完整示例（smart_bid 智能标书）

```jsonc
{
  "branding": {
    "name": "智能标书",
    "subtitle": "Smart Bid Assistant",
    "icon_text": "标",
    "icon_gradient": "from-blue-500 to-indigo-600"
  },
  "list": {
    "title": "标书项目",
    "create_button": "新建标书项目",
    "card": {
      "subtitle": "$.meta.buyer",
      "stats": [
        { "label": "已填字段", "value": "$.meta.filled" },
        { "label": "待确认", "value": "$.meta.pending", "color": "amber" },
        { "label": "附件", "value": "$.meta.attachments" }
      ]
    }
  },
  "create": {
    "title": "创建标书项目",
    "description": "说明你要做什么，并上传相关材料",
    "submit_button": "创建标书项目",
    "sections": [
      {
        "id": "intent",
        "title": "你要做什么？",
        "fields": [
          { "id": "description", "kind": "textarea", "label": "任务描述", "placeholder": "例如：根据招标文件生成投标文件…" }
        ]
      },
      {
        "id": "upload",
        "title": "上传项目材料",
        "fields": [
          {
            "id": "files",
            "kind": "file-upload",
            "accept": [".docx", ".pdf", ".jpg", ".png", ".zip"],
            "categories": [
              { "label": "招标文件", "description": "招标公告、招标文件、采购文件", "color": "blue" },
              { "label": "公司资质", "description": "营业执照、资质证书、开户信息", "color": "amber" }
            ]
          }
        ]
      }
    ]
  }
}
```

参考仓库里 `smart_bid` 方案的完整 `ui.json` 与它的角色技能（看它怎么写 `.ui/state.json` 喂卡片）。

## 5. 接进 solution

- `solution.yaml`：`type: embedded`（或省略，默认按需推断）、`layout_type: solution-app`、`skill_tools_enabled: true`。
- `ui.json` 放**方案根目录**（与 `solution.yaml` 同级）。
- 角色技能负责往 `.ui/state.json` 写 `pipeline` / `meta`，界面据此渲染。

写完回主 `SKILL.md` §9 的流程发布：`blade solution publish --org <组织> solutions/<id>`。
