---
name: dev
description: "Claude + Codex 对抗性协作工作流。需求访谈 → 分级 → 按规模执行。手动触发：/dev。"
user-invocable: true
hooks:
  PreToolUse:
    - matcher: "Write|Edit"
      hooks:
        - type: command
          command: "${CLAUDE_SKILL_DIR}/guard-source-code.sh"
  Stop:
    - hooks:
        - type: command
          command: "rm -f \"$(git rev-parse --show-toplevel 2>/dev/null || pwd)/.small-mode\"; echo '⚠️ 结束前检查：1) 自动化测试全部通过？2) 页面级验证完成？3) docs/specs/ 与代码一致？'"
---

# Dev — Claude + Codex 对抗性协作工作流

Claude 作为产品架构师，Codex 作为独立工程师。根据变更规模走不同深度的流程。

## 工具规范

- **Codex MCP**：`mcp__codex__codex`（新任务）/ `mcp__codex__codex-reply`（同会话追加）。sandbox: `danger-full-access`，approval-policy: `never`
- **Pencil MCP**：涉及 UI 时，在 Codex prompt 中指定 `.pen` 文件路径和节点 ID
- **降级**：Codex 不可用时 Claude 自行完成
- **文件持久化**：每阶段产出先 Write 写入文件。文档路径：`docs/specs/YYMMDD-{feature-name}/`
- **提问**：只有产品目标、公开契约、安全边界、数据语义或不可逆操作不明确时才使用 `AskUserQuestion`；普通实现细节自行判断。

## 阶段 0：需求访谈 + 分级（所有规模）

1. 并行启动 2-3 个 explorer agent 调查代码库（相似功能、相关架构、集成点）
2. 仅澄清会改变产品边界或风险的关键问题，不追求固定轮数或置信度
3. 自主判断任务规模；只有重大设计边界才请求确认：

| | 大 | 中 | 小 |
|--|---|---|---|
| **信号** | 跨 3+ 模块，或改 core 协议 | 跨 2 模块，或新增 API/DB | 单模块，不改接口 |
| **文件数参考** | >20 | 9-20 | ≤8 |

模块 = core / host / server / web / cli

编码前先读 `.claude/skills/coverage-scan/SKILL.md`。

完成必要的边界确认后执行：
- 小改动：`Bash: touch .small-mode`（写到项目根目录，解除源代码编辑限制，结束时自动清理）
- 中/大改动：`Bash: rm -f .small-mode`

```
--- 阶段 0 完成：需求已对齐，规模 = {大/中/小} ---
```

---

## 小改动流程

Claude 直接编码，不走 Codex。

1. **编码**：Claude 直接修改代码
2. **验证**：lint / build / typecheck / 测试
3. **提交 PR**

---

## 中改动流程

Claude 做轻量文档，Codex 编码。⛔ Claude 不直接改源代码。

### 1. 精简需求

关键决策列表（D-01, D-02...），写入 requirements.md。不需要完整 EARS。

### 2. 精简设计

架构 + 文件清单 + 关键决策，写入 design.md。**跳过 Codex 审查。**

### 3. Codex 编码

拆 1-2 个任务，逐任务调 Codex。每任务完成后验证 + 原子 commit。

**Codex prompt 模板（目标导向，不要在 prompt 里重复 design.md 的细节）：**

```
读取以下文档，然后完成任务：{任务描述}
- docs/specs/{date}-{feature}/requirements.md
- docs/specs/{date}-{feature}/design.md

自行阅读相关源文件，按照 design.md 的架构意图实现。完成后运行验证命令。

只输出代码、diff 或测试结果。不要解释、不要总结、不要废话。
```

**禁止**在 prompt 里重复 design.md 中的实现细节（函数签名、变量名、代码骨架等）。Codex 会自己读文档。

### 4. 验证 + PR

自动化验证，更新 specs，提交 PR → `/babysit-pr`。

---

## 大改动流程

完整对抗性协作。⛔ Claude 不直接改源代码（hook 强制）。

### 1. 需求文档

EARS 方法论。**关键决策编号 D-01, D-02...**，写在「关键决策」章节。
写入 requirements.md → 自动打开（zed / code）→ 用户确认，同时询问：

> "技术设计写完后你需要再确认一次，还是我直接开干？"

### 2. 技术设计 + Codex 验证

Claude 写 design.md → Codex 审查（发现问题直接修复，结论写 review.md）→ 整合更新 design.md

### 3. 任务拆分 + Codex 编码

**垂直切片**，3-5 个任务，写入 tasks.md：

```markdown
- [ ] 1. 任务名
  - **文件**: 涉及文件
  - **做什么**: 说明（目标，不是步骤）
  - **完成标准**: 可验证
  - **关联决策**: D-xx
```

逐任务调 Codex。每任务：验证 → 原子 commit → 报告。

**Codex prompt 模板（目标导向，不要在 prompt 里重复 design.md 的细节）：**

```
读取以下文档后完成 tasks.md 中的任务 {N}：
- docs/specs/{date}-{feature}/requirements.md
- docs/specs/{date}-{feature}/design.md
- docs/specs/{date}-{feature}/tasks.md

自行阅读相关源文件，按照 design.md 的架构意图实现。完成后运行验证命令。

只输出代码、diff 或测试结果。不要解释、不要总结、不要废话。
```

**禁止**在 prompt 里重复 design.md 中的实现细节（函数签名、变量名、代码骨架等）。Codex 会自己读文档和源文件，实现细节由它自主决策。

自主决策不打断用户：小问题直接修，大变更保守记录，不阻塞的问题 `gh issue create`。

### 4. Review + 验证

- Codex 硬审（bug / 安全 / 性能）→ 发现问题直接修复（每个问题单独 commit），结论写 review.md
- 自动化验证（lint / build / typecheck / 测试）
- Claude Review（可读性、风格、过度工程、需求覆盖）
- 端到端测试（有 browser 工具自己做）

### 5. 反思（独立上下文）

启动全新 Codex agent：

```
读取以下文件，对本次实现做全面反思：
- docs/specs/YYMMDD-{feature-name}/requirements.md
- docs/specs/YYMMDD-{feature-name}/design.md
- git diff main

检查维度：
1. 代码质量：更简洁写法、重复代码、过度抽象
2. 架构合理性：模块边界、扩展性、一致性
3. Scope reduction：逐条核对 D-01, D-02...

⚠️ 只修改 git diff 中已有的文件。禁止重构 diff 外的代码。

对每个问题：直接修复，每个问题单独 commit。
总结写入 docs/specs/YYMMDD-{feature-name}/reflection.md。
```

Claude 审视修改，不合理回退。**有修改时重跑验证。**

### 6. 文档对齐 + PR

1. 更新 specs 反映最终实现
2. Codex 将经验写入 CLAUDE.md
3. 提交 PR → `/babysit-pr`
