# 技术设计 - AGENTS.md 注入与运行时环境感知

> 本 spec 已被 [Prompt / Context Assembly](../260817-prompt-context-assembly/) 取代：当前 AGENTS.md 类正文、Skill catalog 和 runtime context 均作为 sourced User Context，不再进入 system prompt。本文仅保留为历史决策记录。

## 架构概览

新增能力分布在两条独立的路径上：

```
[运行时] PromptBuilder.build_prompt(...)
   ├─ 新增参数: network_online: bool | None
   └─ 在 _join_parts(...) 调用里新增两段:
       ├─ _build_agents_md(user_workspace)   # 读 ~/.blade/AGENTS.md + workspace/.blade/AGENTS.md
       └─ _build_runtime_context(network_online)  # <runtime-context> 段

[Engine 装配] ChatOrchestrator/PromptBuilder 调用方:
   └─ 根据 BRAVE_SEARCH_API_KEY 计算 network_online，传给 PromptBuilder

[沙盒构建] docker/sandbox-images/default/
   ├─ 新增 AGENTS.md.tmpl    (手写维护，纯文本)
   └─ Dockerfile:
       ├─ COPY AGENTS.md.tmpl /root/.blade/AGENTS.md
       └─ COPY apt-packages.txt requirements-*.txt /opt/blade/sandbox-meta/
```

不引入新模块、不改 core 协议、不改 LLM 调用接口。

## 涉及文件

| 文件 | 改动 |
|---|---|
| `host/src/blade_agent/host/orchestrator/prompt.py` | 新增 `_build_agents_md` 和 `_build_runtime_context` 两个静态方法；`build_prompt` 增加 `network_online: bool \| None = None` 参数；`_join_parts` 调用里插入两段 |
| `host/src/blade_agent/host/orchestrator/chat.py`（或实际调用 PromptBuilder 的 orchestrator 文件） | 调用 build_prompt 时传 `network_online` |
| `host/src/blade_agent/host/engine.py`（或 orchestrator 构造处） | 从 `BLADE_NETWORK_ONLINE` 解析得到 `network_online: bool` 并向下传递。解析规则：去除空白后小写匹配 `{"true", "1", "yes"}` 为 True，其他一律 False（包括未设置） |
| `.env.example` | 在 "Web Search" 段之前新增一个 "Runtime Environment" 段，加入 `BLADE_NETWORK_ONLINE` 注释和默认值说明 |
| `docker/sandbox-images/default/AGENTS.md.tmpl` | **新增**，沙盒预置的 AGENTS.md 内容（见下方"AGENTS.md 模板内容"） |
| `docker/sandbox-images/default/Dockerfile` | 末尾新增两个 COPY 步骤，把 AGENTS.md.tmpl 和 6 个清单文件放到容器内对应路径 |
| `host/tests/test_prompt_builder.py`（新增或追加） | 单测覆盖：两文件都存在/只存在一个/都不存在/读取失败/network 联网/离线/`<runtime-context>` 始终输出 |
| `tests/test_sandbox_image.py` 或新增 smoke 测试 | 验证镜像里 `/root/.blade/AGENTS.md` 和 `/opt/blade/sandbox-meta/*` 存在（如有现成的镜像 smoke 测试加一两条断言即可；没有就只做手动验证） |

## PromptBuilder 改造细节

`build_prompt` 签名增加：
```python
network_online: bool = False
```
（默认 False = 离线，符合"安全默认值"原则：不显式声明联网就当成离线）

`_join_parts(...)` 调用里在 `_build_cwd_info` 之后、`_build_env_keys_hint` 之前插入两段：

```python
self._build_agents_md(user_workspace=user_workspace),
self._build_runtime_context(network_online=network_online),
```

### `_build_agents_md(user_workspace)` 行为

1. 按顺序尝试读两个路径：
   - `Path.home() / ".blade" / "AGENTS.md"`
   - `user_workspace / ".blade" / "AGENTS.md"`（仅当 `user_workspace` 不为 None）
2. 每个文件存在时读取（utf-8）；不存在静默跳过；读取失败 `logger.warning` 后跳过
3. 把读取到的每段包成 `<agents-md source="home">…</agents-md>` 或 `<agents-md source="workspace">…</agents-md>`
4. 两段之间用空行分隔；都没读到就返回空串

### `_build_runtime_context(network_online)` 行为

- 参数类型 `bool`（不是 `bool | None`），默认 `False`（离线）
- `network_online is True`：
  ```
  <runtime-context>
  当前网络状态：联网
  你可以使用 web_search / web_fetch 等联网工具检索互联网信息。
  </runtime-context>
  ```
- `network_online is False`：
  ```
  <runtime-context>
  当前网络状态：离线
  当前环境无法访问互联网，不要尝试调用 web_search、web_fetch 或任何外部 HTTP API。
  </runtime-context>
  ```

## Engine 侧

在 engine 装配阶段计算一次：
```python
def _parse_network_online() -> bool:
    raw = os.environ.get("BLADE_NETWORK_ONLINE", "").strip().lower()
    return raw in {"true", "1", "yes"}

network_online = _parse_network_online()
```
通过现有的 orchestrator/PromptBuilder 调用链向下传递。具体如何接入由实现时按现有代码风格决定
（可以放到 ChatOrchestrator 构造参数里，也可以每次 build_prompt 调用时即时计算）。

## `.env.example` 改动

在 "Builtin Tools" 段之后、"Memory" 段之前新增：

```bash
# ==================== Runtime Environment ====================
# 当前部署是否能访问公网。默认 false（离线）。设为 true 才会告诉智能体可以联网，
# 智能体会据此决定是否尝试调用 web_search / web_fetch 等联网工具。
# 这个开关只影响 system prompt 里给智能体的提示，不会启用/禁用任何工具本身——
# 工具是否注册由对应的 API key（BRAVE_SEARCH_API_KEY、JINA_API_KEY 等）单独控制。
# BLADE_NETWORK_ONLINE=false
```

## AGENTS.md 模板内容（`docker/sandbox-images/default/AGENTS.md.tmpl`）

```markdown
# 关于你的运行环境

你运行在 Blade 沙盒（隔离的 Linux 容器）里。用户文件和你的工作目录在 /workspace。

## 已预装的工具和包

下面列出环境里已经装好的东西。任务匹配时直接用，不需要先检查存在性，
也不要重复 pip/npm install。

### 运行时和系统工具
python 3.12 (uv), node + npm, bash, git, curl, jq,
ffmpeg, imagemagick, tesseract-ocr（含中文语言包）,
libreoffice, poppler-utils, antiword
（中文 + 西文字体已预装，matplotlib 出图不会乱码）

### Python - 数据 / 科学
numpy, scipy, pandas, matplotlib, seaborn, scikit-learn, statsmodels, sympy, cartopy

### Python - 办公文档
python-docx, openpyxl, xlrd, xlsxwriter, python-pptx, pypdf, pdfplumber, pdf2image, reportlab

### Python - 媒体
Pillow, opencv-python, imageio, librosa, soundfile, moviepy

### Python - Web / 后端
fastapi, flask, django, uvicorn, requests, httpx, aiohttp, beautifulsoup4, lxml,
sqlalchemy, psycopg2, pymysql, redis, pymongo

### Python - AI / NLP
openai, anthropic, langchain, chromadb, tiktoken, nltk, jieba, sentence-transformers

## 完整清单

精确版本或上面未列出的包查这里：
- 系统命令：/opt/blade/sandbox-meta/apt-packages.txt
- Python 包：/opt/blade/sandbox-meta/requirements-{sci,office,media,web,ai}.txt
```

> 注：实际包名以仓库当前 requirements 文件里的为准，模板里写的代表性包名 Codex 编码时需对照
> 现有 requirements-*.txt 校正一遍（漏写、过时的删掉，多余的不补）。

## Dockerfile 改动（在 `RUN mkdir -p /workspace /opt/blade/skills` 这一行附近追加）

```dockerfile
# AGENTS.md 与包清单元数据（供智能体读取）
RUN mkdir -p /root/.blade /opt/blade/sandbox-meta
COPY AGENTS.md.tmpl /root/.blade/AGENTS.md
COPY apt-packages.txt requirements-sci.txt requirements-office.txt \
     requirements-media.txt requirements-web.txt requirements-ai.txt \
     /opt/blade/sandbox-meta/
```

> requirements 文件在更早的 RUN 步骤已经 `COPY ... /tmp/` 用于 pip install，这里再 COPY 一次
> 到 `/opt/blade/sandbox-meta/` 是有意为之（保留供运行时查询，不依赖临时目录）。

## 测试策略

- **PromptBuilder 单测**：
  - `~/.blade/AGENTS.md` 存在 + `workspace/.blade/AGENTS.md` 不存在 → 只有 home 段
  - 两个都存在 → 两段都出现，且 home 在前
  - 都不存在 → system prompt 不含 `<agents-md>`
  - 文件读取抛 `UnicodeDecodeError` → 不抛异常，记 warning
  - `network_online=True/False/None` → 分别校验输出
  - 用 `tmp_path` + `monkeypatch.setenv("HOME", ...)` 隔离 home 路径
- **手动验证**：
  - 本地 build 沙盒镜像（`scripts/build_sandbox_images.sh`），起容器后 `docker exec ... cat /root/.blade/AGENTS.md` 确认内容
  - 起一个本地会话，临时 export 一个 `BRAVE_SEARCH_API_KEY=test` 验证 system prompt 里出现"联网"段；unset 后验证出现"离线"段（可以打印 PromptBuilder 输出来看）

## 风险与约束

- 单文件 1500 行限制：`prompt.py` 当前 373 行，加两个方法约 +60 行，远低于上限
- 不破坏 `solution` 现有 `AGENTS.md.j2` 机制：那是 Solution 模板系统，路径在 solution 目录下、注册时编译，与本次注入完全独立
- `network_online` 默认 None（旧调用者无需改动）；但本次会**显式更新所有现网调用点**让它传值，避免出现"忘记传 → 一直没有 runtime-context 段"
