# 第三阶段候选清单

本清单只记录候选，不在第二阶段删除任何能力。所有候选都必须在上线后结合真实观测数据再次评审。

| 候选 | 第二阶段替代路径 | 仍需观察的数据 | 兼容依赖 | 建议回滚窗口 |
| --- | --- | --- | --- | --- |
| 旧“新建项目”技术表单 | 软件工厂首页自然语言草稿、文件夹、Git、模板入口 | `factory_legacy_control_used(control=create_project)` 与新入口错误率 | 历史书签、上传创建、ZIP 导入 | 至少两个正式发布周期 |
| 手工看板建卡、拖拽和状态编辑 | 项目页任务进度投影，由主智能体委派和验收 | `factory_legacy_control_used(control=create_task/edit_status/agent_config)` | 历史任务、五态数据、后台恢复 | 至少两个正式发布周期 |
| Git 主导航 | 对话、文件/成果和发布；Git URL 继续保留 | `factory_legacy_control_used(control=git_tab)` | 历史书签、代码审查和恢复流程 | 至少两个正式发布周期 |
| `/agent-board/*` 历史页面 | `/p/{id}/chat`、`/tasks`、`/files`、`/publish` | `factory_entry_opened(source=legacy_board)` | 外部书签、自动化测试、历史通知链接 | 至少三个正式发布周期 |
| `.agents/AGENTS.md` 项目约定路径 | 项目根 `AGENTS.md` | 旧项目回退命中率 | 历史项目文件 | 在迁移证据完整前不删除 |

## 明确不进入候选

- 导入和导出；
- 模板中心；
- 历史 Project、Task、Session 数据；
- `agent_board_*` 表和五态任务状态；
- `/api/agent-board` 服务端契约；
- 文件、预览、发布和运行服务能力。
