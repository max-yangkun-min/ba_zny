# 公文校对插件：内部契约

本插件有三个参与者，共享下面的约定。改约定必须同时改三处，并更新本文件。

- **Skill**（`skills/official-doc-proofread/`）：智能体按它校对，并调用 `scripts/write_comments.py` 把结果写成 Word 批注。
- **后台**（`server.py`，stdio MCP）：读取 docx、解析批注、采纳/忽略、保存。
- **页面**（`editor.html`，MCP App）：左右布局的校对界面。

平台契约（一期，不能改）：`docs/specs/261102-mcp-app-file-opener/design.md`（BA 仓库）。要点：页面握手后收到 `ui/notifications/tool-input` `{arguments:{file:{path,name,revision}}}`；调用工具时 `_meta["cn.com.bladeai.agent/file"]` 为 `"read"` 或 `"save"`；后台从 `_meta["cn.com.bladeai.agent/files"]` 取下载/上传地址；文件版本变化时宿主重发 tool-input。

## 1. 批注格式（脚本写，后台读）

- 作者：`AI校对`。只解析这个作者的批注；其他人的批注原样保留，不显示。
- 正文：`[<可信度>][<类别>] 建议：<建议>；原因：<原因>`
  - 可信度：`高` `中` `低`
  - 类别：`错别字` `用词` `标点` `语病` `数字日期` `规范表述`
  - 建议：替换后的文字；为空表示「删除」；为 `—` 表示「仅提示，需人工核实」
- 后台解析要宽容：一期格式 `[高] 建议：…；原因：…`（无类别，类别记为 `用词`）、全角半角括号与冒号、分号变体都要认。
- 批注锚定到出错的那段文字（`commentRangeStart/End`），不跨段。

## 2. 校对条目（后台 → 页面）

```json
{
  "id": "c3",                 // 批注 id，作为条目唯一标识
  "paragraph": 2,             // 正文段落序号（从 0 起，与 paragraphs 数组一致）
  "start": 5, "end": 7,       // 段落文本内的字符偏移（按 Unicode 码点）
  "original": "报消",
  "suggestion": "报销",       // "" = 删除；"—" = 仅提示
  "action": "replace",        // replace | delete | check
  "reason": "错别字",
  "category": "错别字",
  "confidence": "高"
}
```

## 3. 工具（全部 `_meta.ui.visibility: ["app"]`，模型不可见）

| 工具 | 文件模式 | 入参 | 返回 `structuredContent` |
| --- | --- | --- | --- |
| `load_document` | read | 无 | `Document` |
| `resolve_findings` | 无 | `{document_id, accept:[id], ignore:[id]}` | `Document`（内存中已采纳/忽略，尚未写回文件） |
| `preview_document` | 无 | `{document_id, paragraphs:[{text}]}`，后续分块 `{document_id,offset}` | `{data:base64,size}`；每块最多 256 KiB |
| `save_document` | save | `{document_id, paragraphs:[{text}]}` | `{saved:true}` |

`Document`：

```json
{
  "document_id": "…",
  "dirty": false,            // 内存中有未写回的采纳/忽略
  "paragraphs": [{"text": "…", "heading": 0, "findings": [条目…]}],
  "summary": {"total": 10, "confidence": {"高": 7, "中": 2, "低": 1}, "category": {"错别字": 4, "标点": 3}}
}
```

- 采纳：`replace` 用建议替换原文，`delete` 删除原文，都删掉这条批注；`check` 不能采纳，只能忽略。替换要保留所在 run 的格式。
- 忽略：只删除批注。
- `save_document` 先把 `paragraphs` 里被用户手动改过的段落写入（移除与改动范围重叠的 AI 校对建议，保留人工批注、锚点及范围外的建议），再把内存中的文档上传。未改的段落保持原 XML 不动。
- 文档缓存最多 16 份，过期返回业务错误「编辑内容已过期，请重新打开文件」。

## 4. 页面交互（对标 `../reference/` 里的录屏截图）

- 左右布局：左侧正文（约 62%），右侧建议栏（约 38%，最小 300px）。窄于 720px 时上下排列。
- 左侧：每个条目在正文对应文字下加下划线，颜色按类别：错别字/用词/语病 红、标点 紫、数字日期 蓝、规范表述 橙；低可信度用虚线。
- 悬停（或点击）下划线：右侧对应卡片高亮并滚到可见位置；文字下方弹出浮层：
  - `replace` / `delete`：显示「替换为：<建议>」或「删除」按钮，点击即采纳；
  - `check`：显示原因；
  - 都有「忽略该处建议」。
- 右侧顶部统计：全部提示数，以及高 / 中 / 低可信度与各类别的数量；点击数字按该维度筛选，再点取消。
- 右侧卡片：`原文 › 建议`，或 `原文  说明`（删除显示红色「删除」）；悬停卡片时正文对应文字高亮；当前卡片展开显示原因和「采纳」「忽略」按钮。
- 采纳/忽略后：下划线和卡片消失，统计更新，顶部提示「有未保存的修改」，「保存」按钮可用。
- 顶部工具条：文件名、「保存」、「重新校对」（发 `ui/message`：「请用公文校对技能重新校对文件 <path>」）。
- 正文使用本地打包的 docx-preview 0.3.7 渲染原始 Word（表格、图片、字号、颜色、页眉页脚、编号等），只在对应文本节点叠加校对标记。不用纯文字重建文档。
- 正文可直接编辑；编辑过的段落其上的条目移除。保存按文字差异局部替换，保留未变的 run 属性、图片、链接、段落与包内资源；新增换行和制表符使用 Word 对应节点。
- 预览用沙盒内当前文档生成，可包含未保存的修改；通过 app-only 工具分块读取，不给 iframe 暴露文件授权。无法可靠对应的复杂段落仅展示，不绑定错误的编辑位置。
- 没有任何条目时，右侧显示「暂无校对建议。在对话中让智能体“校对这份文件”即可开始。」
- 文件版本变化：没有未保存修改时自动重新加载；有未保存修改时提示，由用户决定（沿用一期）。
- 所有文案为业务语言，不出现状态码、英文报错、路径。
- 单文件、无外链（离线可用），< 2 MiB。

## 构建与依赖

`npm ci && npm run build` 将 `src/editor.js` 和 docx-preview/JSZip 打包进单文件 `editor.html`。运行不请求 CDN；`THIRD_PARTY_NOTICES.txt` 保留依赖许可。字体名称与 Word 一致，未嵌入且浏览器未安装的字体会按浏览器字体回退。

## 浏览器基线

0.2.1 固定按 chrome90/firefox78 目标构建。正文编辑不强制 plaintext-only，粘贴事件剥离富文本；页面缩放使用 transform 并同步占位尺寸，观察器在 requestAnimationFrame 中更新布局。外层共享 Frame 需具备无原生 dialog 方法时的回退，且展开/收起不能重新加载 iframe。
