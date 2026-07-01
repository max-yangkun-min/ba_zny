# 示例方案（Embedded）：简历初筛助手

一个 **embedded 类型 + `solution-app` 布局**的解决方案示例：以「招聘岗位」为项目，上传 JD + 一批简历，两个内嵌技能先把 JD 解析成结构化要求、再逐份简历匹配打分排序，平台页面负责「项目列表 + 创建表单 + 结果对话」，你不写任何前端。

- **类型**：`embedded`（复用平台页面）
- **布局**：`layout_type: solution-app`（应用式：项目列表 + 创建表单 + 对话工作区，配 `ui.json`）
- **角色**：1 个
- **内嵌技能**：2 个 —— `jd_parse`（岗位解析）+ `resume_match`（简历匹配打分）
- **对标**：这是 embedded 里较完整的形态（用 `ui.json` 做上传表单）；和 [custom-fpv-drone-strike.md](custom-fpv-drone-strike.md) 的自建地图应用形成「一简一繁」。

## 1. 场景与目标

HR/用人经理要筛一个岗位的一批简历：
1. 新建一个「招聘岗位」项目，在创建表单里**填 JD + 一次上传多份简历**；
2. 助手把 **JD 解析成结构化要求**（硬性条件 + 加分项 + 权重）；
3. 逐份简历**解析 → 匹配打分 → 排序**，给出「通过/待定/不通过」结论、匹配理由与风险点；
4. 列表卡片显示「候选人数 / 通过初筛 / 待定」，点进去看排名与逐条理由。

## 2. 为什么是 embedded（+ solution-app）

- 有「上传一批文件 → 处理 → 出结果」的诉求，正好是 `solution-app` 布局（项目列表 + 上传表单 + 对话）的用武之地，用 `ui.json` 配一下就有界面，**不用写前端**。
- 打分/排序的判断力在两个技能里，平台只管界面渲染——这就是 embedded 的定位。
- 对比：如果要在页面上做交互式图表/看板那种平台给不了的界面，才需要 custom。这里不需要。

## 3. 目录结构

```
resume-screening/
├── README.md
├── logo.svg
├── solution.yaml
├── ui.json                     # solution-app 界面：品牌 + 列表卡片 + 创建表单
├── roles/
│   └── default/
│       ├── role.yaml
│       └── AGENTS.md.j2
└── skills/
    ├── jd_parse/
    │   └── SKILL.md
    └── resume_match/
        └── SKILL.md
```

## 4. `solution.yaml`

```yaml
id: resume-screening
name: 简历初筛助手
manifest_version: 3
version: "0.1.0"
description: 上传 JD 与一批简历，自动解析要求、逐份匹配打分排序、给初筛结论
type: embedded
layout_type: solution-app
logo: logo.svg
skill_tools_enabled: true
roles:
  - default
```

## 5. `ui.json`（solution-app 界面）

```jsonc
{
  "branding": {
    "name": "简历初筛助手",
    "subtitle": "Resume Screening",
    "icon_text": "简",
    "icon_gradient": "from-emerald-500 to-teal-600"
  },
  "list": {
    "title": "招聘岗位",
    "create_button": "新建岗位筛选",
    "card": {
      "subtitle": "$.meta.position",           // 卡片副标题=岗位名，取自会话 state.meta
      "stats": [
        { "label": "候选人", "value": "$.meta.total" },
        { "label": "通过初筛", "value": "$.meta.passed", "color": "emerald" },
        { "label": "待定", "value": "$.meta.pending", "color": "amber" }
      ]
    }
  },
  "create": {
    "title": "新建岗位筛选",
    "description": "填写岗位要求（JD）并上传候选人简历，可一次多份",
    "submit_button": "开始筛选",
    "sections": [
      {
        "id": "jd",
        "title": "岗位要求（JD）",
        "fields": [
          {
            "id": "jd",
            "kind": "textarea",
            "label": "岗位描述与要求",
            "placeholder": "粘贴 JD：岗位职责、硬性条件（学历/年限/证书/专业）、加分项（技能/项目/行业经验）…"
          }
        ]
      },
      {
        "id": "resumes",
        "title": "上传简历",
        "description": "支持一次上传多份，pdf / word 均可",
        "fields": [
          {
            "id": "files",
            "kind": "file-upload",
            "accept": [".pdf", ".docx", ".doc"],
            "categories": [
              { "label": "候选人简历", "description": "一份或多份候选人简历", "color": "emerald" }
            ]
          }
        ]
      }
    ]
  }
}
```

> 卡片上的 `$.meta.position` / `total` / `passed` / `pending` 由角色技能在处理时写进会话文件 `.ui/state.json` 的 `meta`（见 §8），界面据此渲染。

## 6. `roles/default/role.yaml`

```yaml
id: default
name: 招聘初筛官
version: "0.1.0"
description: 解析 JD、逐份简历匹配打分排序、给初筛结论
local_skills:
  - jd_parse
  - resume_match
imported_skills: []
```

## 7. `roles/default/AGENTS.md.j2`

```jinja
你是「招聘初筛官」。今天是 {{ current_date }}。

用户创建岗位时给了 JD 和一批简历（在会话工作目录里）。按下面两步走，**每步先读对应技能再动手**：

1. 先 `blade skill use jd_parse`，把 JD 解析成**结构化岗位要求**（硬性条件 must-have + 加分项 nice-to-have + 权重），拿不准的硬性条件跟用户确认，别自己定。
2. 再 `blade skill use resume_match`，对**每一份**上传的简历解析并按岗位要求打分，得出排序与「通过初筛 / 待定 / 不通过」结论、匹配理由与风险点。

处理过程中维护会话文件 `.ui/state.json` 的 `meta`（`position` 岗位名、`total` 候选人数、`passed` 通过数、`pending` 待定数），让列表卡片实时显示进度。

最终在对话里给出：① 排名表（候选人 / 得分 / 结论 / 一句话理由）；② 每位候选人的匹配明细（命中/不满足哪些硬性条件、加分项、风险点）。**只依据简历事实打分**，简历没写的不要脑补；对存疑处（空窗期、频繁跳槽、信息缺失）标注为风险而非直接淘汰。
```

## 8. 技能 `skills/jd_parse/SKILL.md`

```markdown
---
name: 岗位解析
description: 把岗位 JD 解析成结构化要求——硬性条件、加分项与权重，供简历匹配打分
---

# 岗位解析

把用户给的 JD 文本解析成**结构化岗位要求**，供 resume_match 打分用。

## 产出结构

### 一、硬性条件（must-have，任一不满足即「不通过」）
- 学历 / 专业 / 工作年限 / 必需证书或资质 / 硬性技能。每条写清判定标准（如「本科及以上」「≥3 年后端」）。

### 二、加分项（nice-to-have，带权重，用于打分）
- 技能、项目经历、行业经验、稳定性等。每项给**权重**（合计 100），并写清「什么样算满足、算部分满足」。

### 三、岗位画像（一句话）
概括这个岗位在找什么样的人，供打分时把握尺度。

## 规则
- **区分硬性 vs 加分**：只有明确「必须/要求」的才进硬性；「优先/加分/熟悉」进加分项。
- **权重要合理且透明**：权重分配写清依据（岗位最看重什么）。
- **拿不准就问**：JD 含糊（如没写年限）时，向用户确认后再定硬性条件，不要擅自设定。
```

## 9. 技能 `skills/resume_match/SKILL.md`

```markdown
---
name: 简历匹配打分
description: 逐份简历解析并按岗位要求打分排序，给初筛结论、匹配理由与风险点
---

# 简历匹配打分

对**每一份**简历，按 jd_parse 产出的岗位要求打分。没有结构化岗位要求就先做 jd_parse。

## 每份简历产出
- **解析摘要**：学历/专业、总工作年限、关键技能、代表项目。
- **硬性条件核对**：逐条命中/不满足（不满足哪条要写明）。
- **加分项得分**：按权重逐项给分并汇总（0–100）。
- **结论**：`通过初筛` / `待定` / `不通过`（硬性缺项→不通过；边界情况→待定）。
- **理由与风险**：一句话匹配理由 + 风险点（空窗期、频繁跳槽、信息缺失、与岗位不符处）。

## 汇总产出
- **排名表**：按综合得分排序（候选人 / 得分 / 结论 / 一句话理由）。
- 更新 `.ui/state.json` 的 `meta`（total/passed/pending）。

## 规则
- **硬性一票否决**：任一硬性条件不满足即「不通过」，但把亮点也写出来供参考。
- **只据简历事实**：没写的能力不臆断；存疑标风险，不直接当事实淘汰或加分。
- **可解释**：每个分数能对应到简历里的具体依据，别给不可追溯的分。
- **逐份处理、及时更新计数**：每处理完一份就更新 `state.meta`，让卡片进度实时变化。
```

## 10. `README.md`（要点）

```markdown
# 简历初筛助手

以「招聘岗位」为项目，上传 JD + 一批简历，自动解析岗位要求、逐份匹配打分排序，给初筛结论与理由。

## 角色
- default（招聘初筛官）：先解析 JD（jd_parse），再逐份简历匹配打分（resume_match）。

## 用法
新建岗位 → 填 JD + 上传简历 → 得到排名表与每人匹配明细。
```

## 11. 交互流程（一次筛选）

1. 用户点「新建岗位筛选」，在表单里填 JD（textarea）、上传 5 份简历（file-upload），提交。
2. 会话启动，智能体：
   - `blade skill use jd_parse` → 把 JD 拆成硬性条件（本科+、≥3 年后端、会 Go）+ 加分项（微服务/高并发/开源项目，带权重）；含糊处先跟用户确认。
   - `blade skill use resume_match` → 逐份简历解析、核对硬性、打加分分、给结论；每处理一份更新 `.ui/state.json`（total=5，passed/pending 递增）。
3. 列表卡片实时显示「候选人 5 / 通过初筛 3 / 待定 1」；点进去看排名表与每人明细。

## 12. 发布与验证

```bash
# 在工作区把上面文件写到 solutions/resume-screening/
blade solution publish --org <组织> solutions/resume-screening
# 成功返回 /open-solution?id=<组织>/resume-screening，打开即用
```

校验要点：`solution.yaml`/`role.yaml` 的 `id`/`name`/`version` 必填；两个技能 `SKILL.md` frontmatter `name`/`description` 非空；`ui.json` 放方案根目录、`layout_type: solution-app`；技能用扁平 `skills/<id>/` 布局。
