# 实施计划

> **已被取代。** 本文档记录 2026-07-31 当时的 SemVer + `release/X.Y` 方案，现行的三条线（beta / rc / LTS）规则见 `.claude/skills/release/SKILL.md`。

- [x] 1. 固化分支与版本规则
  - 将完整规则收敛到 release Skill
  - 明确 main、懒创建 release 分支、SemVer、支持周期与保留策略
  - _需求：1、2、5_

- [x] 2. 统一 alpha、beta、正式版 CI
  - 三个阶段都通过 GitHub Release / Pre-release 创建 tag
  - 三个阶段都构建 GHCR、ACR 镜像并发布同版本 SDK
  - 维护分支 hotfix 也走完整发布流程
  - 移除独立 alpha workflow 和手动 beta 入口
  - _需求：2、3_

- [x] 3. 新增 release Skill
  - 定义发版相关触发语句
  - 固化建议 tag、说明理由、强制确认和 gh CLI 操作流程
  - 使用 quick_validate 校验 Skill
  - _需求：4_

- [x] 4. 更新项目永久记忆和入口文档
  - 更新 README、CLAUDE.md、AGENTS.md
  - 让智能体在任何发版请求中强制读取 release Skill
  - _需求：4、5_

- [x] 5. 验证并创建 PR
  - 运行 actionlint、Skill 校验和关键词覆盖检查
  - 复核改动范围和任务状态
  - 提交、推送并创建中文 PR
  - _需求：1、2、3、4、5_
