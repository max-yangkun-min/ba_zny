---
name: 投标文件生成与编辑
description: >-
  当用户需要根据招标文件和投标公司资质图片，自动拆分投标文件格式并生成可编辑投标文件时使用。
sandbox:
  type: default
stages:
  - id: prepare
    name: 资料准备
    steps:
      - n: 1
        label: 用户上传到「上传文件」；拆模板、识图（步骤 1–3）
  - id: draft
    name: 文件填写
    steps:
      - n: 2
        label: fill_plan、预演确认、生成 docx（步骤 4–7）
  - id: review
    name: 交付检查
    steps:
      - n: 3
        label: 填后扫描闭环与附件检查（步骤 7–9）
---

## 何时使用

用户需要制作、补全、改写或检查投标文件时使用本技能，尤其适用于以下场景：

- 已有招标文件，需要从招标文件中自动拆分投标文件格式并填写投标文件。
- 用户提供投标公司的营业执照、资质证书、许可证、账户信息、身份证件等图片，需要作为资格证明材料插入投标文件。
- 需要根据招标文件提取项目名称、采购人、工期、质量要求、报价要求、资格条件、响应文件组成和签章要求。
- 需要从用户上传的招标文件、资质图片、证件图片、说明文件中读取可确定信息，并把模板中所有可填写的表格格子和横线占位尽量填完整。
- 需要输出可继续编辑的 Word 投标文件，并附带缺失项清单或人工确认项。

## 输入要求

1. **材料来源**：招标文件、参考 Word、资质/证照图片须由用户上传到会话目录 `上传文件`（或用户在对话中明确给出的路径）。**禁止**使用本机固定盘符路径代替用户上传；未上传且未给出路径时，应提示用户上传，不得臆造演示资料位置。
2. 招标文件：优先支持 `.docx`。技能必须从招标文件中的“投标文件格式/资格文件/商务文件”等章节自动拆分投标文件模板。
3. 投标模板：默认不需要用户输入；只有用户明确要求覆盖时，才可传入外部模板。
4. 公司资料：图片或扫描件应来自用户提供的真实材料，不得编造证照、人员、业绩或编号。
5. 路径容错：文件名含中文括号、全角标点、空格等时，不要要求用户重命名；路径缺少扩展名时自动尝试同名 `.docx`、`.doc`；工具按会话工作区与同目录文件做匹配。
6. 填写信息：缺少投标报价、授权代表、项目经理、联系方式、保证金信息等关键字段，或从上传文件中无法明确识别/存在多个候选值时，先生成待确认清单，通过对话向用户确认，不要臆造。

## 执行流程

> **与 frontmatter `stages` 的关系**：`stages` 仅用于规划面板的三段里程碑；**实际执行以本节 Mermaid 与下文步骤 1–9 为准**，不要因 stages 只有 3 步而跳过 fork、fill_plan 或填后闭环。

```mermaid
flowchart TD
    A[1. 用户上传 Word + 图片] --> B[2. prepare_tender_workspace<br/>拆模板 / 扁平化图片 / 列出参考 Word]
    B --> DR[2.5 prepare_document_reading<br/>fork:Agent 读招标文件+参考Word<br/>整理成 文档资料.json（facts+notes）]
    DR -->|无 .docx no_documents| Q3
    DR --> Q3{3a. 问用户：图片识别模式？}
    Q3 -->|content| D[3. 详细识图<br/>fork:Agent + 抽字段<br/>prepare_image_reading_batches<br/>collect_image_insights]
    Q3 -->|filename_only| D2[3. 仅文件名分类<br/>无 fork、瞬时<br/>prepare_image_reading_batches<br/>collect_image_insights]
    D --> P4[4. prepare_template_fill_plan<br/>枚举模板空位 + 读 文档资料.json + 注入图片字段]
    D2 --> P4
    P4 -->|status=ready| P4b[fork:Agent<br/>子智能体看 文档资料/招标原文/图片字段，决定每个 slot 填什么<br/>→ fill_plan.json]
    P4 -->|status=no_slots 成稿无空位| GIMG[直接 create_bid_docx<br/>仅追加资质图片到附件区]
    P4b --> E[5. inspect_bid_fill_requirements<br/>套用 fill_plan 预演仍空白的字段]
    E --> F[6. AskUserQuestion<br/>问 confirmation_items（仅 fill_plan 填不上的）]
    F --> G[7. create_bid_docx<br/>按 fill_plan 寻址写入 / 检查完整性 / 输出文件]
    GIMG --> G
    G -->|status=needs_fill_plan| P4
    G -->|status=needs_more_fields| F
    G -->|uncertain_images 非空=插入失败| Z[人工检查图片文件]
    G -->|全部通过| H[交付]
```

> 严禁跳过任一步骤。**步骤 4 依赖步骤 3 的产物**：`prepare_template_fill_plan` 会把图片识别字段（身份证号/营业执照号等）打进填写任务 JSON，因此必须在步骤 3 的 `collect_image_insights` **之后**调用——不要在 `collect_image_insights` 之前抢跑步骤 4，否则子智能体拿到的图片字段是空的（工具已加守卫，会返回 `needs_image_insights` 拦截）。识图的 fork（步骤 3 content 模式）可以和后续步骤的准备工作穿插，但 fill_plan 任务的生成点必须在图片汇总之后。
> 7-9 由 `create_bid_docx` 一次完成；`remaining_placeholders` 非空时回到 6 补字段，`uncertain_images` 非空表示个别图片插入失败需人工检查文件。
> **模板空位由谁枚举**：填写所需的模板空位由步骤 4 `prepare_template_fill_plan` 内部的 `enumerate_template_slots` 按 slot_id 逐个枚举（代码可靠、100% 覆盖），交给填写子智能体决定每个空位填什么——不再有独立的"关键词扫描模板字段清单"环节。

规范流程严格按下面步骤执行（步骤 1、2、**2.5**、3–9），不要跳步、不要把多个步骤揉进一次工具调用。

### 步骤 1 — 输入资料（用户带外）

用户上传招标文件 `.docx` + 参考投标 Word（可多份）+ 资质/证照图片到 `session_dir/上传文件`。本步骤由用户完成，主智能体只需识别有哪些文件。

### 步骤 2 — 从招标文件中拆分投标模板

调用 `prepare_tender_workspace`。该工具完成 4 件事：

1. 复制招标文件 → `投标文件生成与编辑/原始资料/招标文件/`
2. 从招标文件中自动拆分出投标文件模板 → `原始资料/投标模板/招标文件自动拆分投标文件模板.docx`
3. 把全部资质图片**扁平**复制到 `原始资料/公司资质/`（**去掉所有原嵌套目录**，重名加 `-N`）—— 子智能体只读 1 层路径，不再因深嵌套+全角空格触发"文件不存在"
4. 列出参考 Word 清单到 `参考资料清单.json`（仅路径列表，不再抽字段——抽字段交给 fill_plan 子智能体）

模板需要填哪些空位，由步骤 4 `prepare_template_fill_plan` 的 `enumerate_template_slots` 在生成填写计划时按 slot_id 枚举，本步骤不再单独扫描字段清单。

不需要用户输入投标模板；模板直接从招标文件拆出。

### 步骤 2.5 — 读取并整理上传文档（prepare_document_reading）

> **顺序**：在步骤 2 之后、步骤 3 识图之前调用。本步骤只读 Word 文档，与图片识别互不依赖。

调用 `prepare_document_reading`。它把上传的 **招标文件原文 + 参考投标 Word** 各自拆成结构化文本，写进一个"文档整理"任务 JSON，返回 `fork_batch`。主智能体按 `fork_batch.agent_arguments` 调**一次** `fork:Agent`：子智能体只用 Read+Write，把每份文档整理成紧凑事实——`facts`（键值，如投标人名称/统一社会信用代码/招标项目编号/工期）+ `notes`（自由文本，如业绩、资格要求）——写到 `文档资料/文档资料.json`。

看返回 `status`：
- `ready`：返回 `fork_batch`，按它 fork 一次，等子智能体写完 `文档资料.json` 
- `no_documents`：没有可读 .docx（只有图片）。已写出空 `文档资料.json`；后续仅凭图片字段 + 招标摘要填写，你需要先结束子智能体

**为什么单独成步**：步骤 4 的填写子智能体改读这份整理好的紧凑事实（替代直接读整篇原始 Word），上下文负担更小——尤其照顾上下文较短的本地模型。**注意**：这是**单次** fork、不切块、不分批（与已删除的两阶段"知识库"分块流水线不同）。

子智能体身份边界与下文步骤 3/4 共用（只能 Read+Write，禁止 AskUserQuestion / 业务工具 / 再 fork，路径逐字符照抄，不确定就不写不编造）。

### 步骤 3 — 识图（先问用户选模式），完成后 → 步骤 4 — 智能填写计划

**步骤 4 依赖步骤 3 的图片识别结果，必须在步骤 3 的 `collect_image_insights` 之后再生成填写计划**（修正旧版"两步可并行"的说法——`prepare_template_fill_plan` 内部要读取已汇总的图片字段）。识图本身的 `fork:Agent`（content 模式）耗时较长，可以先发起；但 `prepare_template_fill_plan` 这一调用点要落在图片汇总之后。两者都就绪后进入步骤 5。

#### 步骤 3 — 识图（两种模式，先问用户选哪种）

**进入步骤 3 之前，必须先用 `AskUserQuestion` 让用户选模式**：

- **content（详细识图）**：fork 子智能体逐张识图，抽字段 + 判章节。覆盖率高，token 成本高
- **filename_only（仅按文件名分类）**：**不 fork**，按文件名关键词直接归类。0 token、几乎瞬时

依次调用：
1. `prepare_image_reading_batches(image_recognition_mode=<用户选择>)` —— 不传或传无效值会直接报 `needs_user_choice` 强制问用户
2. content 模式：按 `execution_waves` 分轮 `fork:Agent`；filename_only 模式：跳过 fork
3. 调 `collect_image_insights` 汇总

#### 步骤 4 — 智能填写计划

依次调用：
1. `prepare_template_fill_plan` 生成 fill plan 任务：枚举模板所有空位 + **读取步骤 2.5 整理好的 `文档资料.json`（facts+notes）** + 注入图片识别字段。返回里 `reference_source` 标明用的是 `document_records`（步骤 2.5 的整理结果）还是 `raw_docx`（未跑步骤 2.5 时回退直接读原始 Word）。看返回的 `status`：
   - `ready`：正常，返回 `fork_batch`，继续第 2 步
   - `no_slots`：模板里没有可填空位（多半用户传的是**已排版完成的成稿**而非待填模板）。工具已自动写出空 `fill_plan.json`，**不要 fork**，直接进步骤 7 `create_bid_docx`（只把资质图片追加到附件区）。若用户其实想要"从招标文件拆白模板来填"，改用 `prepare_tender_workspace`（不传 `template_file`）重新拆模板
   - `needs_image_insights`：抢在图片汇总前调了——回步骤 3 先 `collect_image_insights`
   - 返回带 `reference_warning`：既没有历史投标参考件、也没有步骤 2.5 的文档资料，已退化为仅凭图片字段 + 招标原文填写，照常 fork 即可（缺的字段后续会作为待确认项询问用户）
   - 返回带 `document_records_warning`：没找到 `文档资料.json`（步骤 2.5 未执行），已回退为本步骤直接读原始 Word。想减轻子智能体上下文负担可先补跑 `prepare_document_reading`
2. 按 `fork_batch.agent_arguments` 调一次 `fork:Agent`。子智能体读 `文档资料.json`（或回退时的原始 Word）/ 招标原文 / 图片字段与 `image_anchors`，写入 `fill_plan.json` 的 `entries`（每个 slot 填什么）和 `image_plan`（每张图插在哪个锚点后；拿不准可留空，由步骤 7 兜底到附件区）
3. fill_plan 是**填值与插图计划的主数据源**；落盘时 `create_bid_docx` 还会在其后叠加一层轻量关键词/canonical 兜底（只填仍空的 slot、不覆盖已写入值），用于救回子智能体漏填或 slot_id 写偏的字段——所以"无任何 canonical"并不准确，canonical 是兜底而非主路径

#### 子智能体身份边界（步骤 3 和 4 共用）

- 子智能体**严禁**调用：`AskUserQuestion`、`blade skill run`、其他业务工具、`fork:Agent`/`Agent`
- 子智能体只能用 Read + Write，路径**逐字符**按 task JSON 字面值传
- 子智能体不确定的字段直接跳过，不要瞎填
- **完成开关（自动收尾）**：每个子任务 JSON 都带一个 `完成开关` 字段，初始 `未完成`；子智能体**写入 output_file 即视为完成、开关翻转为 `已完成`**，提示词要求它每次调工具前自检——一旦为 `已完成` 立即停止、不再调任何工具或输出文字。这是为解决"子智能体做完功能后不主动关闭"而加的显式二元终止信号（实现见 `paths_io.completion_flag_payload` / `completion_switch_prompt`），三处 fork（文档整理 / 识图 / 智能填写）共用

### 步骤 5 — 预演填写、列出仍需确认的字段（inspect_bid_fill_requirements）

> 本步骤依赖 `fill_plan.json`，必须在步骤 4 fork 子智能体写出 fill_plan.json **之后**调用。

调用 `inspect_bid_fill_requirements`。它在模板副本上**预演填写**——套用 `fill_plan.json`（再叠加用户已确认的 manual 字段），然后扫描仍然空白的占位符。判定口径与步骤 7 落盘后扫描**完全一致**，因此报出来的就是真正还缺的字段。返回：

- `confirmation_items`：套用 fill_plan 后**仍空白、且带 label** 的字段（每项含 `field` / `question` / `section` / `preview`）。**已被 fill_plan 提取填上的字段不会出现在这里**——不会再把已提取的字段当成缺失来问，也不会带着空值问用户。
- `filled_slot_count`：fill_plan 已填的空位数
- `remaining_field_count`：仍需确认的字段数
- `status`：`ready`（无空位，直接进步骤 7 生成）/ `needs_user_confirmation`（有空位，进步骤 6）/ `needs_fill_plan`（fill_plan 尚未生成，回步骤 4）

纯下划线签字位、盖章位不上报；只有能识别出业务 label 的空位才进入 `confirmation_items`。

### 步骤 6 — 提问用户

`status="ready"` 时跳过本步骤，直接进步骤 7。否则主智能体调用 `AskUserQuestion`，**一次性**问完 `confirmation_items` 中的全部字段（来自步骤 5 的预演，或步骤 7 落盘后扫描的 `remaining_confirmation_items`）：

- 每项按其 `question` 询问，可把 `preview`（占位符所在上下文）作为提示展示给用户
- 用户答复后，把确认值组装成 `bid_letter_fields` 字典传给步骤 7。
  ⚠️ **key 必须用 `confirmation_items` 里每项的 `field` 字段原样照抄**，不要改名、不要加"公司/投标人"前缀、不要用参考件里的别名。
  例如该字段是 `统一社会信用代码`，就写 `{{"统一社会信用代码": "..."}}`，**不要**写成 `{{"公司营业执照号": "..."}}`；是 `职称` 就写 `职称`，不要写成 `项目负责人职称`。
  key 对不上会导致确认值填不进去、同一字段被反复询问。

`confirmation_items` 里只会是套用 fill_plan 后**仍空白**的字段。**禁止**把已被 fill_plan 填上的字段（项目负责人 / 身份证号 / 注册编号 / 投标日期 / 联系方式 / 标段 等）拿来问用户，也禁止返回为"需要您手动填写 Word"。

### 步骤 7 — 生成投标文件（create_bid_docx）

> `fill_plan.json` 已在**步骤 4** 由子智能体写好；本步骤**不要**再次调用 `prepare_template_fill_plan` 或 fork。若 `fill_plan.json` 不存在，返回 `status="needs_fill_plan"` 时回到**步骤 4**，不是在本步骤内重做 fill plan。

调用 `create_bid_docx(bid_letter_fields=<步骤 6 用户确认>)`。工具读 `fill_plan.json`：`entries` 按 `slot_id` 寻址写入（段落 `p{N}.r{M}`、表格 `t{N}.r{M}.c{K}`）；`image_plan` 按 `after_anchor_id` 把每张图**独立成段**内联插入到指定锚点之后（不与文字混排），`image_plan` 未覆盖的图片兜底追加到文末「资格证明文件（附件）」分区。

**步骤 8（本工具内 — 填后扫描）**：落盘后重新打开输出 docx，扫描仍空着的占位符（仅带 label 的上报，签字/盖章位不上报）。关注 `remaining_placeholders`、`unfilled_count`、`remaining_confirmation_items`、`inserted_image_count` / `source_image_count` / `uncertain_images`。

**步骤 9（本工具内 — 落盘产物）**：`输出文件/<项目名+标段>.docx`、`生成报告.json`、`投标函填写报告.json`、（如有）`投标文件待确认事项.md`。

**完整性闭环（必须执行）**：
- `status="needs_more_fields"`（`remaining_placeholders` 非空）→ 把 `remaining_confirmation_items` 通过 `AskUserQuestion` 一次性问完，用户答复合并进 `bid_letter_fields` 后**重调 `create_bid_docx`**，直到 `status="created"` 且 `unfilled_count=0` 才算完成
- `status="created"` → 检查 `uncertain_images` 是否为空；非空说明个别图片**插入失败**（非定位问题），需人工检查该图片文件是否损坏

**禁止**在 `unfilled_count > 0` 时声称已完成。回复用户必须以 `unfilled_count` 为准，不得用模型推断替代。

### 失败回退

读取 `create_bid_docx` 返回的报告：

- `bid_letter.missing_fields` **或** `remaining_placeholders` 非空 → 回到**步骤 6**，向用户确认所有空位字段后重新调 `create_bid_docx`，直到 `unfilled_count=0`
- `uncertain_images` 非空 → 这些图片**插入失败**（如文件损坏），需人工检查图片文件本身；不得隐瞒未插入的图片
- `status="needs_more_fields"` → 把 `remaining_confirmation_items` 喂给 `AskUserQuestion` 问完，合并进 `bid_letter_fields` 后重调，循环到 `status="created"` 且 `unfilled_count=0`

回复用户时必须以工具返回的 `missing_fields` / `unfilled_count` / `inserted_image_count` / `source_image_count` 为准，不得根据模型推断声称已填或已插入。

## 输出要求

- 主要产物：填写完成或可继续编辑的投标文件，优先为 `.docx`。
- 辅助产物：`工作清单.md`、`填写项映射.json` 或 `待确认事项.md`。
- 回复用户时使用业务语言，说明文件路径、已完成内容、仍需确认的事项，不使用技术实现细节替代业务结论。

## 可用工具

本技能包含工具：`blade skill use bid_generate` 的输出已含全部工具及参数签名，用 `blade skill run bid_generate <工具名> --args '<json>'` 执行。

- `prepare_tender_workspace`：从会话 `上传文件`（或用户明确给出的路径）整理招标文件和资质图片；从招标文件自动拆分可编辑投标模板并返回 `editable_template_file`。资质图片扁平复制到 `公司资质/`（去掉原嵌套目录），并列出参考 Word 到 `参考资料清单.json`。模板空位枚举在步骤 4 的 `prepare_template_fill_plan`。
- `prepare_document_reading`（步骤 2.5，在步骤 2 之后、识图之前）：把上传的招标文件原文 + 参考投标 Word 拆成结构化文本，生成"文档整理"任务并返回 `fork_batch`。主智能体 fork **一次**，子智能体只用 Read+Write 把每份文档整理成紧凑事实（`facts` 键值 + `notes` 自由文本）写到 `文档资料/文档资料.json`。**单次 fork、不切块**。没有可读 .docx 时返回 `status="no_documents"`（已写空 plan、不要 fork、直接进步骤 3）。后续 `prepare_template_fill_plan` 会自动读取这份 `文档资料.json`，替代直接读原始 Word 喂给填写子智能体——减轻其上下文负担。
- `prepare_image_reading_batches`：为资质图片生成识图任务；默认 `batch_size=4`、`max_parallel_batches=2`。**关键参数 `image_recognition_mode`**：
  - `"content"`（默认）：fork 子智能体识图，主智能体按 `execution_waves` 分轮执行，同一轮最多并行 2 个，每个 batch 传 `agent_arguments`。**⚠️ 不要传 `forbid_user_questions`**——子智能体不提问已由其提示词约束；一旦传它会把 `AskUserQuestion` 从工具表里排除、并在 fork 后传染给主智能体，导致后续无法向用户确认（提问失败）。子智能体只读图写 md，没有提问需求。
  - `"filename_only"`：跳过 fork，按文件名关键词直接归类落盘，返回 `status="lite_mode_complete"`、`batches=[]`
  - **必须由主智能体先用 `AskUserQuestion` 让用户选模式再传参**，不要默认走 filename_only
- `collect_image_insights`：汇总子智能体写入的 `图片识别/*.md`，后续检查和生成工具会自动读取其中字段和图片分类；完成它之前不得向用户确认投标字段。
- `inspect_bid_fill_requirements`：在模板副本上套用 `fill_plan.json` 预演填写，扫描仍空白的占位符，返回 `confirmation_items`（**只含 fill_plan 填不上、仍需用户确认的字段**）。判定口径与 `create_bid_docx` 落盘后扫描一致，已被 fill_plan 提取的字段不会被当成缺失，也不会带空值来问。依赖 fill_plan.json，须在步骤 4 之后调用；未生成时返回 `status="needs_fill_plan"`。
- `prepare_template_fill_plan`：枚举模板所有空位 + **优先读取步骤 2.5 的 `文档资料.json`（facts+notes）替代直接读原始 Word**（没跑步骤 2.5 时回退直接读参考 Word 与招标文件原文，返回带 `document_records_warning`）+ 注入图片识别字段，落盘 task JSON 让子智能体决定每个空位填什么。返回 `fork_batch` 与 `reference_source`（`document_records`/`raw_docx`），主智能体按它 fork:Agent 一次。子智能体只用 Read+Write，禁止调用任何业务工具。**必须在 `collect_image_insights` 之后调用**（否则返回 `needs_image_insights`）。既无参考件又无文档资料也能用（返回带 `reference_warning`，仅凭图片字段+招标原文填）；模板无空位时返回 `status="no_slots"` 并自动写出空 plan，主智能体直接进 `create_bid_docx` 追加图片即可，不要 fork。
- `create_bid_docx`：读 `fill_plan.json` 并按 `slot_id`（段落 `p{N}.r{M}`、表格 `t{N}.r{M}.c{K}`）寻址写入为主，**其后叠加一层关键词/canonical 兜底**（`_auto_fill_bid_letter` + 通用确认值落位 + 残留清理，只填仍空的 slot、不覆盖已写入值），用于救回子智能体漏填/slot_id 写偏的字段。该预演/落盘填写流程与 `inspect_bid_fill_requirements` 共用同一实现 `apply_all_fills`，判定口径一致。`fill_plan.json` 不存在时返回 `needs_fill_plan`；模板无空位时由 `prepare_template_fill_plan` 已写出空 plan，本工具据此只追加资质图片。重点查看返回的 `llm_fill.filled_count` / `llm_fill.failed_count`、`unfilled_count` / `remaining_placeholders` 和 `image_insight_count`。`fill_plan.json` 不存在时返回 `status="needs_fill_plan"`，应先调 `prepare_template_fill_plan`。
  - **不再有"关键字段缺失"前置拦截**：fill_plan 是填写主来源，工具不会因为旧字段判断而暂停生成；真正还缺什么以下面的填后扫描为准。
  - **填后完整性扫描**：落盘后会重新打开输出 docx，扫一遍仍空着的占位符（带 label 的才上报，签字/盖章位不上报），结果放在 `remaining_placeholders` + `unfilled_count` + `remaining_confirmation_items`。`unfilled_count > 0` 时返回 `status="needs_more_fields"`，主智能体必须把 `remaining_confirmation_items` 喂给 `AskUserQuestion` 问完，把答复合并进 `bid_letter_fields` 后重调本工具，直到 `unfilled_count=0`。

## 验证方式

1. 工具返回的招标文件、自动拆分投标文件模板和资质图片路径均存在。
2. 输出文件可打开，正文不为空，资质图片能正常显示。
3. 招标文件中的关键要求已进入填写项或待确认事项。
4. 没有编造投标公司资质、报价、人员证书或证件编号。
5. `inspect_bid_fill_requirements` 中列出的不确定字段已先经过用户确认；未确认字段仍保持模板空白。
6. 已根据上传文件和用户确认信息，尽量填写模板中所有可对应的横线占位和表格填写格；未填写位置必须有“无法从上传文件明确得到/等待用户确认”的原因。
7. 投标函自动填写后的字段仍位于模板原有横线位置，字段 run 保留 underline 样式。
8. 普通正文中没有下划线或表格填写格的位置未被自动重写；表格字段只写入对应空白/占位单元格。
9. 输出文件名和封面项目行包含项目名称和标段。
10. 图片已按 fill_plan 子智能体输出的 `image_plan` 插到正文对应章节锚点之后（**不会插进目录页**）；每张图独立成段、可正常显示、未与文字混排。`image_plan` 未覆盖的图片兜底追加到文末"资格证明文件（附件）"分区。
11. `uncertain_images` 仅包含插入失败（如文件损坏）的图片；正常情况下应为空。
12. `source_image_count` 与 `inserted_image_count` 对得上；如存在 `uncertain_images`，需人工检查对应图片文件。
13. 新增附件段落字体、字号、缩进和样式均继承模板正文，而不是固定成某个字号。
14. 默认流程没有依赖外部投标模板；如无法从招标文件拆分模板，已明确说明阻塞原因。

15. 图片超过 1 张时，主对话没有批量读取图片；已先由子智能体按 `execution_waves` 分轮读取并写入 `图片识别/*.md`，同一轮并发数不超过 `max_parallel_batches`，`collect_image_insights.record_count` 与已识别图片数一致。
16. 子智能体没有调用 AskUserQuestion；所有投标标段、报价、日期、项目负责人等确认项均在 `collect_image_insights` 后由主智能体统一询问（步骤 5–6）。
17. `prepare_tender_workspace` 返回的 `reference_doc_count` 大于 0 时，回复和生成报告必须说明已参考上传 Word，且 `inspect_bid_fill_requirements.reference_extracted_fields` 已参与自动填写。
