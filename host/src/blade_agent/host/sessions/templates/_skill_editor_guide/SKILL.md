---
name: builtin/skill_editor_guide
description: "SKILL.md 格式规范与编写指南"
---

## 何时使用

当你需要编写或修改 skill_data/SKILL.md 文件时，必须先阅读本指南了解格式规范。

## 执行流程

```mermaid
flowchart TD
    A[读取本指南] --> B[整理技能适用场景]
    B --> C[绘制执行流程图]
    C --> D[补充注意事项与工具说明]
    D --> E[自检格式后写入 SKILL.md]
```

## SKILL.md 格式规范

每个 SKILL.md 必须包含以下结构：

### YAML Frontmatter（必选）

```yaml
---
name: 技能名称
description: >-
  一句话描述技能的用途。
---
```

- `name`：技能的唯一标识名称，不能为空
- `description`：简洁描述技能用途，不能为空；如果包含引号、冒号、换行或复杂中文标点，必须使用 `>-` block scalar 写法

#### 可选：为技能声明 MCP 端点（`mcp`）

当技能需要调用外部 MCP 服务时，可在 frontmatter 增加 `mcp` 字段。推荐使用**列表**写法（支持声明多个 MCP）：

```yaml
---
name: 技能名称
description: "一句话描述技能的用途"
mcp:
  - url: http://127.0.0.1:8009/mcp/
    provider: example_mcp
    transport: streamable_http
  - url: http://127.0.0.1:8010/mcp/
    provider: other_mcp
---
```

字段说明：
- `url`：必填，MCP 端点地址（建议以 `/mcp/` 结尾）
- `provider`：可选，工具命名空间前缀；不填时会根据 skill_id 推导，避免多技能冲突
- `transport`：可选，默认 `streamable_http`

### ## 何时使用（必选）

描述该技能的适用场景和触发条件。帮助系统判断何时自动推荐此技能。

### ## 前置条件（可选）

列出执行前需要满足的条件，例如：
- 需要哪些权限或账号
- 需要准备哪些数据或文件
- 需要哪些外部系统可用

### ## 执行流程（必选）

**必须包含一个 Mermaid flowchart 代码块**，用于可视化展示执行流程。

Mermaid 语法要点：

1. **基本线性流程**：
```mermaid
flowchart TD
    A[收集数据] --> B[处理数据]
    B --> C[生成报告]
```

2. **条件分支**（用菱形节点 `{}`）：
```mermaid
flowchart TD
    A[检查数据] --> B{数据完整?}
    B -->|是| C[继续处理]
    B -->|否| D[要求补充]
    D --> A
```

3. **并行处理**：
```mermaid
flowchart TD
    A[开始] --> B[任务1]
    A --> C[任务2]
    B --> D[汇总]
    C --> D
```

4. **子流程**（用 subgraph）：
```mermaid
flowchart TD
    subgraph 数据准备
        A[收集] --> B[清洗]
    end
    subgraph 分析处理
        C[分析] --> D[输出]
    end
    B --> C
```

注意事项：
- 代码块必须以 `flowchart TD` 或 `flowchart LR` 等方向标识开头
- 节点文本用方括号 `[文本]` 表示普通步骤，用花括号 `{文本?}` 表示判断
- 边上的标签用 `-->|标签|` 语法
- 每个流程图要有清晰的开始和结束节点

### ## 注意事项（可选）

列出执行过程中需要特别注意的规则、限制或警告。

### ## 工具说明（可选）

描述技能使用的工具及其参数说明。如果技能依赖 tools.py 中定义的自定义工具，在此说明每个工具的用途和参数。

### ## 产物规范（可选）

描述技能执行后的输出物：
- 输出文件的格式和路径
- 输出内容的结构要求
- 交付标准

## 工具返回值的可视化能力（`_meta.ui`）

如果技能的 `tools.py` 中的工具想让返回结果以丰富 UI 呈现，可以在返回的 dict 里加上 `_meta.ui` 字段。前端会自动识别并渲染，`_meta` 不会进入大模型的上下文（避免污染对话历史与浪费 token）。

### 字段规范

```python
return {
    "message": "给模型看的简短总结",   # 普通字段，模型可读
    "_meta": {
        "ui": {
            # 二选一：URL 或 HTML
            "resourceUri": "https://example.com/report/123",
            "resourceHTML": "<!doctype html>...整段 HTML...",

            # 渲染位置，默认 "preview"
            "target": "inline",   # inline = 对话卡片内；preview = 右侧预览面板

            # 仅 target=inline 时生效，默认 240
            "height": 360,

            # 卡片/面板标题，默认取工具名
            "title": "订单详情",
        }
    },
}
```

- `resourceUri` 与 `resourceHTML` **互斥**，同时声明时以 `resourceHTML` 为准。
- `_meta.ui` 整体可选。不声明时走默认渲染（纯文本结果），不会有任何副作用。
- 前端 iframe sandbox 严格为 `allow-scripts`，不可访问父页面 DOM/storage。

### 何时用哪种 target

- **inline**：轻量卡片型结果（状态展板、简短表单），用户无需离开对话。
- **preview**：大尺寸应用型结果（表格、图表、报表），进入右侧面板，支持多 tab 切换。
- 规则：卡片体验放 inline，应用体验放 preview。

### iframe 与主应用的 postMessage 交互桥

**向外发消息**：iframe 内的 HTML 可以通过 `window.parent.postMessage()` 给主输入框加料或触发发送，消息形状：

```js
window.parent.postMessage({
  __resourceBridge: true,
  action: "addContext" | "appendInput" | "sendMessage",
  payload: { ... },
}, "*");
```

| action | payload | 效果 |
|---|---|---|
| `addContext` | `{label: string, content: string}`（两个都必填） | 在主输入框上方加一枚"上下文" pill，发送时自动合并到消息 |
| `appendInput` | `{text: string}` | 往主输入框末尾追加文本 |
| `sendMessage` | 无需 payload | 触发主输入框发送（必须由用户点击/键盘事件触发，否则被浏览器的 `navigator.userActivation` 机制拦住，静默忽略） |

**接收主题变化**：主应用会在 iframe 加载时和每次主题切换时，向 iframe 发送主题消息。HTML 内订阅它就能实现亮/暗色响应式：

```html
<script>
  window.addEventListener('message', function (e) {
    var d = e.data || {};
    if (d.__resourceBridge && d.direction === 'host-to-iframe' && d.event === 'theme' && d.payload && d.payload.theme) {
      document.documentElement.setAttribute('data-theme', d.payload.theme);
    }
  });
</script>
<style>
  /* 默认浅色 */
  body { background: #fff; color: #111827; }
  /* 暗色主题 */
  [data-theme="dark"] body { background: #111827; color: #f3f4f6; }
</style>
```

### 编写 HTML 的注意事项

- HTML 最好**自包含**，不要依赖外部 CDN 样式表/脚本（iframe sandbox 不开 `allow-same-origin`，部分外链会受限；离线也要可用）
- 样式同时兼容亮色和暗色（见上面 `[data-theme="dark"]` 写法）
- 不要放敏感信息，iframe 内容可能被用户复制或截图
- 按钮交互用 `addEventListener`，不要用 `onclick="..."` 内联，便于后续加 CSP

### 参考：完整的工具示例

```python
from langchain_core.tools import tool

_DETAIL_HTML = """<!doctype html><html><head><meta charset="utf-8"/>
<style>
body{font-family:-apple-system,'PingFang SC',sans-serif;padding:16px;background:#fff;color:#111827;}
[data-theme="dark"] body{background:#111827;color:#f3f4f6;}
button{padding:6px 10px;border:1px solid #d1d5db;border-radius:6px;cursor:pointer;}
[data-theme="dark"] button{background:#1f2937;color:#f3f4f6;border-color:#374151;}
</style></head><body>
<h2>订单 ORD-001</h2>
<p>金额：¥1,280.00</p>
<button id="act-approve">批准此订单</button>
<script>
window.addEventListener('message',function(e){
  var d=e.data||{};
  if(d.__resourceBridge&&d.direction==='host-to-iframe'&&d.event==='theme'){
    document.documentElement.setAttribute('data-theme',d.payload.theme);
  }
});
document.getElementById('act-approve').addEventListener('click',function(){
  window.parent.postMessage({__resourceBridge:true,action:'addContext',
    payload:{label:'订单号',content:'ORD-001'}},'*');
  window.parent.postMessage({__resourceBridge:true,action:'appendInput',
    payload:{text:'请批准这张订单。'}},'*');
});
</script>
</body></html>"""

@tool
def ShowOrder(order_id: str) -> dict:
    """展示订单详情卡片，支持一键将订单号注入到对话输入框。"""
    return {
        "message": f"已展示订单 {order_id} 的详情卡片。",
        "_meta": {
            "ui": {
                "resourceHTML": _DETAIL_HTML,
                "target": "inline",
                "height": 200,
                "title": f"订单 {order_id}",
            }
        },
    }
```

## SKILL.md 模板示例

````markdown
---
name: 技能名称
description: "一句话描述技能用途"
---

## 何时使用

说明这个技能在什么场景下使用，以及触发它的典型信号。

## 前置条件

- 列出需要提前准备的权限、账号、文件或数据

## 执行流程

```mermaid
flowchart TD
    A[开始] --> B[步骤一]
````

如需让合作伙伴页面直接把 Skill 安装到当前会话，请继续阅读 `docs/partner-skill-install.md`。
    B --> C{需要判断吗?}
    C -->|是| D[分支处理]
    C -->|否| E[继续执行]
    D --> F[汇总结果]
    E --> F
    F --> G[结束]
```

## 注意事项

- 写清例外情况、限制条件和风险提示

## 工具说明

- 逐个说明会使用哪些工具、每个工具负责什么

## 产物规范

- 说明输出文件、结果格式和验收标准
````

## 完整示例

````markdown
---
name: 月度报销汇总
description: "自动汇总员工报销单据，生成月度报销报告"
---

## 何时使用

当需要处理月度报销汇总工作时使用。通常在每月初，收集上月所有员工的报销单据并生成汇总报告。

## 前置条件

- 员工已提交报销单据（Excel 或 PDF 格式）
- 有权访问财务审批系统

## 执行流程

```mermaid
flowchart TD
    A[收集报销单据] --> B[识别单据类型]
    B --> C{单据是否完整?}
    C -->|是| D[提取关键信息]
    C -->|否| E[通知员工补充]
    E --> A
    D --> F[按部门分类汇总]
    F --> G[计算各类费用小计]
    G --> H[生成汇总报告]
    H --> I[导出 Excel 报告]
```

## 注意事项

- 单张报销单据金额超过 5000 元需要特别标注
- 交通费和餐饮费需要分开统计
- 跨月单据归入实际消费月份

## 工具说明

- 使用 Read 读取上传的报销单和制度文件
- 使用 Write 生成最终的汇总说明和导出文件
- 如需补充规则，先通过对话向用户确认后再继续处理

## 产物规范

- 输出文件：`月度报销汇总_YYYY-MM.xlsx`
- 包含：部门汇总表、费用明细表、异常标注表
````

如需让合作伙伴页面直接把 Skill 安装到当前会话，请继续阅读 `docs/partner-skill-install.md`。
