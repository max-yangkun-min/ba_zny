# 固定流程 flows/<名字>.yaml

平台按步骤执行，模型不参与编排。写入时会校验，被拒按错误信息改。

## 格式

```yaml
inputs:                     # 可省；运行时由 workflow:run 的 inputs 传入
  - name: week              # 小写字母开头，与步骤 id 共用命名空间
    description: 自然周，如 2026W40
    default: current        # 只能是字符串（数字、true/false 要加引号）
steps:
  - id: git                 # 可省，省略时按顺序补 s1、s2…
    type: command           # 沙盒里直接跑，不经模型；输出（stdout+stderr）是这一步的值
    description: 拉取提交
    command: git log --since=monday --format=%s
  - id: sum
    type: parallel          # 2–8 条分支同时跑，任一失败其余取消
    branches:
      - - id: dev
          type: agent       # 派一个子智能体
          prompt: 根据 {{git}} 归纳本周研发进展
      - - id: ops
          type: agent
          skill: org/data-analysis   # 可选：带着这个技能做
          prompt: 读 metrics/week.csv 给出周环比
  - id: gate
    type: choice            # command 退出码 0 = 成立；或 prompt（子智能体只答是/否）
    command: test -s issues.md
    then:
      - type: agent
        prompt: 把 issues.md 整理成周报开头的「注意」段
    else_stop: false        # true 时不成立就结束，输出 else_output
  - id: report
    type: agent
    prompt: 把 {{dev}}、{{ops}} 合成周报，写入 周报-{{week}}.md。默认当前自然周，不要问。
result: "{{report}}"        # 可省；默认是最后一步的值
```

## 规则

- `{{id}}` 只能引用输入或已完成的前序步骤；并行组跑完后，组里所有步骤都可引用；choice 跑完后只能引用 choice 自己的 id（哪条分支跑了运行时才知道）。
- 分支里（并行分支、choice 的 then/else）不能再放 parallel 或 choice。
- `end` 只能是它所在列表的最后一步，不能在并行分支里，它的 id 不能被引用。
- 命令步骤在会话工作区里跑；退出码非 0 整条流程失败（允许失败就写 `|| true`）。技能自带的脚本用 `$BLADE_SKILL_DIR/scripts/x.py` 引用，不要写相对路径。
- 步骤总数 ≤ 64；每个命令步骤 300 秒超时；整条 1 小时。
- 每种步骤只认上面示例里的字段，拼错的字段（如 `else_stp`）和输入参数里的未知字段都会被拒。
- 命令里的 `{{id}}` 不能放在算术展开 `$(( ))` 或 heredoc 正文里：先 `n={{n}}` 赋给变量再算，写文件用 `printf '%s' {{id}} > 文件`。
- 命令里要用前序结果就直接写 `{{id}}`（平台把它换成变量引用）；自己写 `$QUOTE` 之类拿不到值。前序结果以环境变量传入：单个值最多 64KiB，一条命令引用的合计最多 512KiB；大内容让前一步写文件、这一步读文件。
- 子智能体运行中不能问用户，缺信息按提示词里的默认值走。要用户先选的放进 `inputs`，由 SKILL.md 在调用前问。
- 满足某条件就提前结束：`choice` 的条件写成「该结束」，`then` 只放一个 `type: end`（可带 output）；后续步骤（包括并行组）写在 choice 后面的顶层。

## 主体是流程时的 SKILL.md（flows/main.yaml）

~~~markdown
---
name: 周报生成
description: 拉取本周 Git 提交、客户反馈和运营数据，并行汇总后生成周报。
---

## 何时使用

用户要本周周报、周总结时。

## 执行流程

本技能按固定流程执行：调用工具 `workflow:run`，skill_id 用本技能的 id，flow 用 main；不要自己拆解或复述步骤，用户提到的周次等要求放进 inputs。

```mermaid
flowchart TD
  git[拉取提交] --> dev[汇总研发进展]
  git --> ops[汇总运营数据]
  dev --> gate{有异常吗}
  ops --> gate
  gate -->|是| flag[标注异常]
  gate -->|否| report[生成周报]
  flag --> report
```
~~~

## 正文里调用内部流程（混合型）

正文某一步写「运行流程 `risk-scan`」，对应 `flows/risk-scan.yaml`。模型走到这一步调用 `workflow:run`（flow 用 `risk-scan`），其余步骤仍由模型按正文执行、可以问人。
