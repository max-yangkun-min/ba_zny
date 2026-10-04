# R04：活跃架构入口与 user-browser 读取预算

关联：BIG #3240（Related to，不表示整项关闭），计划 R04 / D28。
基线：`d4aef8ab8736d9c2d202da146564f17407fdbe58`（exact-main 合成基线）。

## 范围与实现

- `user-browser/SKILL.md` 保留路由、绑定模型、命令速查、参数守卫、操作循环、多任务 checkpoint、目标页隔离、感知证据、错误处理与权限边界。
- 原文移动「选择控件」到「目标页面隔离」之间的细节到 `references/form-controls.md`；「日期和时间控件」到「错误处理」之间的细节到 `references/form-conversations.md`。两段原文逐字保留，入口要求处理对应控件时必读。
- `AGENTS.md` 原来就是 `CLAUDE.md` 的符号链接，保持不变。仅更新实际模块 owner、开发拓扑、共享聊天消费者和 Read 预算事实；保留业务目标、安全规则、兼容策略与 Git 工作流。
- coverage-scan 修正扩展旧别名、双完整 UI 与 Tailwind 旧扫描位置；仍要求检查每个宿主接线及流式/历史两条通道。
- `ba/internal/core/README.md` 明确目录目前只有说明，指向实际 runner/host/server owner；不把空目录写成待补齐循环实现。
- 只在当前架构入口引用的前端重构设计中标注历史基线已被收尾结果 superseded，保留原统计；未批量处理旧 spec 或 issue。

## 实际源码核查

- Web：`web/apps/web/src/agent/chat-host/ChatView.tsx` 导入共享 `ChatPanel`，`exports.ts` 导入共享 `MessageList`，`ChatInput.tsx` 使用 SDK 富输入。
- 扩展：`browser-extension/src/sidepanel/chat-surface.tsx` 直接导入 agent-client/agent-react；`vite.config.ts` 没有旧 Web 源码别名；`sidepanel-app.css` 的扫描来源为侧栏、agent-react 与 ui。
- 运行时：`ba/internal/runner/loop/`、`compaction/`、`tools/`，历史查询/投影：`ba/internal/host/`；Python 业务及内部查询仍存在，不宣称所有路由或所有 Context 消费者已迁 Go。
- `start_server.sh` 默认公开 Go 8020、Python 18020、内部 Go 18021、runner 指标 18122；`ba/cmd/runner/main.go` 的诊断 pprof 默认 18123。正式部署拓扑不从这些开发默认值推导。

## 读取预算验证

执行生产 Python `_format_lines_with_numbers` 函数的 AST 提取版本（不导入无关运行时依赖），使用真实 `%6d\t` 行号格式，附加与当前 Go `formatTextPage` 相同的 MD5 checksum 后缀。入口 303 行，最长行未达到 2000 字符截断限制，低于默认 2000 行 Read 限制。

| 文件 | 编号正文 Unicode 字符 | 完整 Read（含 checksum） | 距 20000 的余量 |
| --- | ---: | ---: | ---: |
| user-browser/SKILL.md | 16671 | 16717 | 3283 |
| references/form-controls.md | 4630 | 4676 | 15324 |
| references/form-conversations.md | 2591 | 2637 | 17363 |
| sandbox-browser/SKILL.md（未改） | 14760 | 14806 | 5194 |

原 user-browser 编号正文 23235 字符，原完整 Read 23281。阈值核查来源：`ba/internal/runner/tools/text_read.go`、`text.go`、Python `_file_read_guidance.py`；不是仅计算磁盘字节数或未编号 Markdown 长度。

预算复查命令（仓库根目录，Python 标准库即可）：

```python
import ast, hashlib
from pathlib import Path
source = Path('host/src/blade_agent/host/tool_host/file_ops.py').read_text()
node = next(n for n in ast.parse(source).body
            if isinstance(n, ast.FunctionDef) and n.name == '_format_lines_with_numbers')
ns = {}
exec(compile(ast.Module(body=[node], type_ignores=[]), 'file_ops.py', 'exec'), ns)
root = Path('builtin/skills/user-browser')
for path in [root / 'SKILL.md', *sorted((root / 'references').glob('*.md'))]:
    text = path.read_text()
    lines = text.splitlines()
    assert len(lines) < 2000 and max(map(len, lines)) < 2000
    body = ns['_format_lines_with_numbers'](lines)
    output = body + '\n\n[checksum: ' + hashlib.md5(text.encode()).hexdigest() + ']'
    assert len(output) < 20000
    print(path, len(body), len(output), 20000 - len(output))
```

## 授权与安全保留核对

验证原 Skill **每一条非空原文行**仍逐字存在于入口与 references 联合文本中；两段迁移内容整块匹配。另核对 CLAUDE 未改动的安全/业务段落逐字匹配基线。

| 边界 | 迁移后位置 |
| --- | --- |
| 用户收回控制时停止、不反复重试 | 入口「前提与绑定模型」「错误处理」 |
| 支付、删除、发布等不可逆操作先确认 | 入口「注意事项」，原文保留 |
| 不跳转无关页，不破坏用户上下文 | 入口「目标页面隔离」，原文保留 |
| 坐标最后降级、目标文字与 hit-test、截图来源、失败重感知 | 入口「参数边界速查」「感知方式怎么选」，原文保留 |
| 上传只用用户明确提供的单个宿主机文件、不猜敏感路径、不操作 OS 文件框 | 入口参数与按需参考提示；参考文件保留上传细节原文 |
| Slider 先 ref 与键盘、说明风险后才坐标降级 | 入口按需参考提示；参考文件保留完整原文 |
| fresh read / 查看截图才可作为业务完成证据 | 入口粗流程、感知方式、多任务协议与参考文件，原文保留 |
| 网页内 Agent 只回答当前问题，不在生成中输入 | 按需必读的 form-conversations 原文 |

## 结果与限制

- 入口及两份 references 的 Markdown 相对链接均存在；架构入口新增文档链接均存在。
- `AGENTS.md -> CLAUDE.md` 保持；sandbox-browser 与基线逐字相同。
- `git diff --check` 通过。
- 纯文档重组未改变代码或权限实现，不机械新增单测、未运行全仓回归；上述验证涵盖真实格式、行数/单行限制、引用与原文保留，不冒充真实浏览器任务验收。
- 不修改 sandbox-browser、不迁移运行时、不更改用户数据/配置、不远程发布、不批量关闭或归档 issue/spec。
