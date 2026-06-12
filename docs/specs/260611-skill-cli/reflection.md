# Skill CLI 实现反思

## 确凿问题与修复

1. `autotune.py` 仍按旧 `RunSkillTool` 维度统计覆盖率与子智能体详情。Skill CLI 化后技能工具执行表现为 `Bash -> blade skill run`，旧统计会漏报或误报。
   - 修复：改为从 Bash 命令中识别 `blade skill run <skill> <tool>`，报告字段改为 `skill_tool_runs`。
   - Commit: `fc701859 fix: 修正 autotune 技能工具统计`

2. `blade --help` 根命令说明仍写着 “v1 范围：memory”，与新增 `blade skill` 命令不一致，会误导沙盒内智能体。
   - 修复：更新根帮助范围，列出 skill / memory / session / bg / deploy 能力。
   - Commit: `517947c2 docs(cli): 更新根命令帮助范围`

3. `SkillKernel` 中仍残留旧 `ListSkillTools` 内核路径 `_list_skill_tools`，测试也继续覆盖“安装依赖后列工具”。这与本设计的 `use` 轻量 AST 摘要、`run` 才安装依赖不一致。
   - 修复：删除 `_list_skill_tools` / `_skill_has_tools` 以及对应旧路径测试，只保留 run 的沙盒执行链路测试。
   - Commit: `8689ab1f refactor(skills): 删除旧工具列举内核路径`

## D-01 至 D-09 核对

- D-01：已落地。5 个旧 skill LLM 工具不再注册；`SkillToolProvider` 已移除为 `SkillKernel` 共享内核。planning 模式保留设计允许的只读 `ReadSkill` 例外。
- D-02：已落地。CLI 增加 `blade skill search/use/run`，支持 `--json` / `--jq`，`run` 支持 JSON args 与长超时。
- D-03：已落地。CLI 只调用 REST；实际工具执行仍经 host `SkillKernel` / `LangChainToolAdapter` / sandbox 机制。
- D-04：已落地。`use_skill` 复用三层回源、registry 下载、首次 skill 绑定与 `workspace_memory` 注入；`run_skill_tool` 通过内核成功执行后同样触发首次绑定，参数校验失败不绑定。
- D-05：已落地。旧 skill 动态注入与 MCP host 注入链路删除；通用 `MutableLoopToolRegistry` 因 headless `submit_result` 仍使用而保留，符合 design.md 的实现期修正。
- D-06：已落地。默认 skill 指引、planning 提示和相关模板已改为 CLI 工作流，未改动核心提示词语义。
- D-07：已落地。前端删除旧 skill 工具名展示特判，保留通用历史回放能力；没有新增 blade skill 专属卡片。
- D-08：已落地。内置 `blade-cli` 技能加入 `blade skill` 命令矩阵与用法提醒。
- D-09：已落地。记忆归因扫描删除，改为提示智能体写记忆时自填 `blade memory write --skill`。

## 范围检查

- 本次修复只修改了 `main...HEAD` diff 中已有文件，另按要求新增本反思文档。
- 未重构 diff 外代码。
- 未修改提示词语义；仅做 CLI help 文案修正。
- 保留的 `RunSkillTool` 文本仅用于历史兼容、compaction/step-ranges 旧会话回放或 spec/review 描述，不属于新执行路径。

## 验证

- `uv run pytest -q`：1656 passed / 111 skipped；仅 `tests/test_sandbox_port_pool.py` 5 个环境基线失败，按任务说明忽略。
- `uv run ruff check core/src/ host/src/ server/src/ tests/`：通过。
- `cd cli && go test ./...`：通过。
