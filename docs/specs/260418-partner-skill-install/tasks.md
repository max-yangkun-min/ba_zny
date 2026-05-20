# 实施计划

- [ ] 1. 后端：installer + API + 事件 + 测试
  - `host/src/blade_agent/host/skills/installer.py` 新建：`PartnerSkillInstallRequest` / `PartnerSkillInstallResult` / `install_partner_skill(session_workspace, req)`；校验 `name` 正则、`files` 非空且含 SKILL.md、禁 `..`/绝对路径/符号链接逃逸；同名目录先 `shutil.rmtree` 再写，幂等。
  - `host/src/blade_agent/host/orchestrator/chat.py` 暴露 `emit_partner_skill_installed(session_id, name, file_count)`，内部复用 `_emit_and_persist_tool_bridge` 写 `action=installSkill` 的 bridge entry（tool_call_id 为空）。
  - `server/src/blade_agent/server/routes/skills.py` 新增 `POST /api/sessions/{session_id}/skills/install`，Depends 现有 auth & engine，校验失败返 422，成功返 `PartnerSkillInstallResult`。
  - `tests/test_partner_skill_install.py` 新建：校验失败 case、正常写盘、幂等覆盖、生效验证（`get_session_skills()` 能扫到）。
  - 扩展 `tests/test_server_e2e.py` 或等价位置加一个 API 级别 case（可选，若成本高可跳过）。
  - **完成标准**：`uv run pytest tests/test_partner_skill_install.py` 全绿；`uv run ruff check` 无新增 error。
  - _需求：需求 1、需求 2、需求 3_

- [x] 2. 前端 + 协议文档 + skill editor guide
  - `web/packages/core/src/schemas/partner-skill.ts` 新建 arktype schema：`name` 正则、`files` 非空、每项 `{path, content}`。
  - `web/packages/core/src/api/partner-skill.ts` 新建 `installPartnerSkill(sessionId, payload)`，封装 POST。
  - `web/packages/core/src/lib/parent-bridge.ts` 改动：envelope 识别后先 switch action，`installSkill` 分支调 schema 校验 + `installPartnerSkill`，其他命中 `HOST_BRIDGE_ACTIONS` 继续现有 `resourceBridgeDispatch`；**不**修改 `HOST_BRIDGE_ACTIONS` 常量；不加 source 校验。
  - `docs/embed-bridge-protocol.md` 新增 `installSkill` 章节：载荷 schema、命名规则 `____`、幂等语义、双通道适用（host→agent 和 child-iframe→parent）。
  - `host/src/blade_agent/host/sessions/templates/_skill_editor_guide/docs/partner-skill-install.md` 新建，详细协议说明（参考 design.md 抽业务语言版本）。
  - `host/src/blade_agent/host/sessions/templates/_skill_editor_guide/SKILL.md` 末尾加一句指引，指向 docs/partner-skill-install.md。
  - **完成标准**：`cd web && pnpm typecheck` 通过；`pnpm lint` 无新增 error；`uv run ruff check` 通过。
  - _需求：需求 1、需求 4_

- [ ] 3. Demo 页面闭环（Claude 直接完成，不走 Codex）
  - `examples/embed/host-demo.html` 加一个按钮"推送合作伙伴 Skill"；发 `installSkill` envelope，payload 包含一个最小 skill：
    - `SKILL.md`：说明"本技能演示 agent→host 桥接"
    - `tools.py`：定义一个 `highlight_cities` 工具，返回值的 `_meta.bridge` 带 `action: map.highlight` + cityIds
  - name 固定 `demo____map-highlight`
  - 不需要改 host 侧消息监听逻辑（已有 `map.highlight` handler）
  - 手动验证：点按钮 → skill 落盘 → 在聊天里让 agent 调这个工具 → 假地图城市高亮切换
