---
name: develop-solution
description: >-
  当用户要求创建、改造、调试或发布 Blade Solution，即可复用的角色、业务提示、局部 Skills、初始化资源和界面组合时使用；
  开发一个普通业务应用时不要触发。
metadata:
  blade_builtin: true
---

# Solution 开发

Solution 是平台公共能力之上的业务工作包，不是另一套运行时。

## 设计原则

1. 先定义反复出现的用户场景、角色和最终成果，确认它确实需要被复用和分发。
2. Solution/Role Prompt 只写该业务场景的目标、边界、流程与结果协议。平台 System Prompt 会始终保留并位于其前面，因此不要重复工具、安全、Mode、时间、环境和 Blade CLI 通用说明。
3. 只把该 Solution 独有且稳定的工作流放进 `local_skills`。跨 Solution 的能力应进入全局 Skill 库；平台操作通过 `blade --help` 按需发现。
4. 模板、示例或初始化资源应帮助用户更快看到真实成果，不要用自动生成的长文档、仓库或任务列表替代成果。
5. 保持一个默认角色即可；只有角色权限、工作方式或界面确实不同才增加角色。

## 实现与验证

- 使用仓库当前的 Solution manifest 和内置示例作为结构真源，不复制旧版 SessionTemplate 设计。
- 分别验证 Solution Prompt 追加在公共平台 Prompt 之后，并仍能看到 Mode、工具和全局 Skill 目录。
- 验证本地 Skills 只对声明它们的角色可见，初始化资源不会覆盖用户已有文件。
- 文件写完后运行 `blade solution validate <solution目录>`，根据 Server 返回的问题修正并重跑，直到明确显示校验通过。Solution Editor 中直接运行 `blade solution validate`，默认校验 `solution_name/`。
- 发布命令与参数以 `blade hub solution --help` 为准；发布前验证清单、角色、模板渲染和打开后的首轮体验。
