# 实施计划

- [ ] 1. SkillClient 新增 download 方法
  - 在 `skill-client.ts` 中新增 `download(skillId): Promise<ArrayBuffer>` 方法
  - 请求 `/skills/{encoded_id}/download` 端点
  - _需求：需求 1_

- [ ] 2. 新建 skill-downloader.ts
  - 实现 `sanitizeSkillId` / `unsanitizeSkillId` / `skillsDir` 工具函数
  - 实现 `downloadSkill` 主函数：ZIP 下载 → 解压 → 查找 SKILL.md → 移动到规范位置
  - 实现递归下载 `[[references]]` 子 skill（深度限制 6，循环检测）
  - 使用系统 `unzip` 命令解压 ZIP
  - _需求：需求 1_

- [ ] 3. types.ts 增加 downloadSkill 依赖签名
  - `CustomToolDeps` 新增 `downloadSkill(skillId: string): Promise<DownloadResult>`
  - 导出 `DownloadResult` 类型
  - _需求：需求 2_

- [ ] 4. custom-tools.ts 新增 download_skill 工具
  - 定义 `download_skill` 工具（参数：`skill_id`）
  - 调用 `deps.downloadSkill(skillId)` 并返回结果
  - _需求：需求 2_

- [ ] 5. plan-mode.ts 增加 skill_id 支持
  - `PlanStep` 接口新增 `skillId?: string`
  - YAML 解析 `validateSteps` 中读取 `skill_id` 字段
  - `write_plan` 工具描述中增加 `skill_id` 字段说明
  - 格式化输出中展示 `skill_id`（如有）
  - _需求：需求 4_

- [ ] 6. plan-mode.ts confirm_plan 自动下载
  - `confirm_plan` 确认后，提取所有 step 的 `skillId`
  - 并行调用 `downloadSkill` 批量下载
  - 下载失败不阻塞，记录 warning
  - _需求：需求 3_

- [ ] 7. agent-manager.ts 添加 additionalSkillPaths
  - `#createAgentRecord` 中 ResourceLoader 配置添加 `additionalSkillPaths: [skillsDir(this.sessionDir)]`
  - 创建 `CustomToolDeps` 时注入 `downloadSkill` 方法（绑定 skillClient + sessionDir）
  - _需求：需求 5_

- [ ] 8. prompts.ts + agent-manager.ts 子智能体改造
  - `makeChildAgentPrompt` 移除 `task` 和 `skillContent` 参数，只保留 `workDir`
  - 新增 `formatChildUserMessage(task, skillName, skillId)` 函数
  - `createChildAgent` 中使用新的 prompt 和 user message 格式
  - _需求：需求 6_

- [ ] 9. 构建验证
  - `pnpm build` 通过 TypeScript 编译
  - `pnpm typecheck` 通过类型检查
  - _需求：所有_
