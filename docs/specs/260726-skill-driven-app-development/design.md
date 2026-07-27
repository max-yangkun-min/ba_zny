# 技术设计

## 架构概览

```text
自然语言新应用 → start-app
  ├─ 范围优先 → product-design → start-app
  ├─ 快速反馈 → 原型反馈 → 正式实现
  └─ 正式实现 → functional-test → 可选 project-management

已有应用修改 → 直接修改 → functional-test
已有项目中的独立工作 → 可选 agent_board
明确上线或分享 → deploy
```

Role Prompt 只负责意图路由；Skill 负责可调整的业务工作方法；平台继续负责鉴权、持久化、
Workspace 隔离、后台 Session、worktree、通知和恢复。

## Skill 设计

- `start-app`：新应用总入口，根据用户原话选择最短可信路径，持续到真实实现和验收。
- `product-design`：只处理会改变产品方向的少量业务决策，确认后交还 `start-app`。
- `functional-test`：根据业务承诺选择真实浏览器用例，失败后提供修复上下文。
- `project-management`：获得授权后保存或维护 Project、Workspace、Session 和项目说明。
- `agent_board`：只在已有项目中委派独立后台工作，复用现有 Kanban CLI。
- `deploy`：只在用户明确要求上线、分享或长期访问时发布。

每条业务规则只有一个权威位置。Role Prompt 不复制模板、浏览器或 Kanban 操作说明。

## 平台与 API

本阶段不新增数据库表、状态机或启动端点。保留：

- `/api/agent-board` REST 和 `agent-board:*` Socket 契约。
- `agent_board_*` 数据表和五种历史状态。
- Project/Session 关联、后台 headless Session、worktree 和 origin Session 通知。
- 本地目录、Git、上传、ZIP、模板和导入导出能力。

后台委派由 `agent_board` 使用现有命令：

```bash
blade kanban project current
blade kanban create --project-id <project_id> --title "<标题>" \
  --description "<完整上下文与验收标准>" --agent default \
  --solution-id app-dev --role-id default --status todo
blade kanban update <task-id> --project-id <project_id> --status done
```

平台根据真实后台运行维护 `running/review`；用户不操作状态。

## 前端

Factory V3 的正式入口为：

1. 描述目标。
2. 从文件夹创建。
3. 从 Git 地址创建。

“描述目标”直接创建普通 App Dev Session 并发送用户原话；文件夹和 Git 入口复用现有导入 API。
Web 请求继续使用 `apiFetch`/`apiFetchResponse`。

## 测试策略

最高优先级是确定性多轮 agent loop 测试，从“帮我写一个图书管理系统”观察 Skill 读取、提问、
工具调用、真实实现、验收失败、修复和回归。补充快速路径、已有应用修改、Skill 静态契约、
Kanban 委派集成、文件夹/Git 创建和导入导出回归。

全量验证包括 Python 测试与 Ruff、Go test/vet/build、Web typecheck/lint/test/build，以及已配置
全家桶中的真实项目、委派和导入导出场景。

## 安全考虑

业务方法由智能体根据上下文判断，但用户隔离、路径边界、外部代码沙盒、worktree 并发、
结果校验和重启恢复仍由平台强制保证。本阶段不为工作方法增加服务端控制层。
