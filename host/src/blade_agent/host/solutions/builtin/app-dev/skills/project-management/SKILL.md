---
name: project-management
description: >-
  用户明确要求维护已有项目名称、目录、Workspace、Session 关联和项目说明，或需要补救历史草稿时
  使用；软件工厂新会话的空名项目由平台自动创建，本 Skill 不负责正常入口的主动创建项目，也不负责看板任务、
  后台委派、需求访谈或应用实现。
metadata:
  blade_builtin: false
---

# 项目维护

软件工厂新会话的首条需求已经由平台自动创建空名项目并关联当前会话。正常开发不要调用本 Skill
创建或登记项目；只有用户明确要求维护已有项目、手动重命名，或确认是未关联的旧/直连入口且需要把历史
草稿补回项目时才使用。

## 普通对话中创建项目需要用户同意

如果当前会话**不是**软件工厂会话（例如普通对话），调用 `platform:project/create` 会被拒绝并返回
`solution_upgrade_required`——因为创建项目会把这段对话升级成软件工厂会话，改变它的形态和能力。

遇到这个拒绝时：

1. 调用 `AskUserQuestion` 询问用户是否同意把这个对话升级为软件工厂项目；说清楚会影响什么（对话变成
   软件工厂会话、进入项目工作区、后续按软件工厂方式开发）。不要用纯文字代替询问。
2. 用户同意后，带 `upgrade_solution=true` 重试 `platform:project/create`（仍按下面的目录规则传
   `path` 和 `name`）。
3. 用户拒绝时，停止创建项目，如实说明没有创建，不要反复追问同一次意图。

## 历史草稿补救

仅在确认不是平台自动建项目的正常入口、且当前 Workspace 确实包含需要保留的历史草稿时，才执行以下
补救。正常自动创建入口不要走这条路径。

1. 从用户目标和当前成果选择可读的业务名称，并据此选择一个尚不存在的新项目目录。只有一句
   需求时就从这句需求提炼名称，不要为了取名反过来追问用户。项目名和目录名禁止使用
   Session ID、UUID 或其他内部标识。
2. 禁止原地保存：当前 Workspace 不能作为目标项目路径。
3. 调用保存命令前确认新项目目录的父目录存在；缺失时只创建父目录，不要预先创建目标目录。
4. 当前 Workspace 还没有任何成果时：用户没有明确要求导入现有代码、连已有 Git 仓库或指定了
   其他技术栈，就先播种软件工厂默认起步骨架（PocketBase + React + Vite + TypeScript +
   Tailwind CSS v4 + shadcn/ui，这是统一起步框架，不要凭空另选）再往下走：

   ```bash
   for i in 1 2 3; do
     curl -fsS -H "Authorization: Bearer $BLADE_API_TOKEN" \
       "${BLADE_API_URL%/}/api/app-dev/templates/software-factory-starter/download" \
       -o /tmp/starter.zip && break
     sleep 1
   done
   unzip -q /tmp/starter.zip -d . 2>/dev/null && rm -f /tmp/starter.zip
   ```

   这份骨架随 blade-agent 一起打包，这条请求打的是 blade-agent 自己的接口，不再
   转发 Blade Hub，离线部署也能正常拿到；请求本身失败（比如服务端异常、沙盒到
   服务端的连接一过性抖动）大概率一次重试就好了，最多重试 3 次，仍然失败就照旧
   退化成空目录起步，不要死循环重试或卡住。这种
   从零起步的情况下第 5 步也无事可做，直接往下走。已有成果时：保存前停止从当前 Workspace
   运行的成果服务。PocketBase 应用要先确认 `pb_migrations` 可以重建数据结构；需要保留的
   可重复示例数据写入不含凭据的 seed 脚本。平台保存时会排除 `.pb` 和 `pb_data`，不得把
   管理员凭据、运行记录或上传文件复制进项目源码。
5. 当前已有可运行成果时，保存成功后从新 Workspace 重启并复验，失败时从原 Workspace 恢复。
   PocketBase 应用在新 Workspace 重新启动实例、应用迁移和安全 seed，不复用原 Workspace 的管理员凭据。
6. 先用 `lazy_tool_search` 查看 `platform:project/create`，再用 `lazy_tool_run` 调用 `platform:project/create`，arguments 提供 `path`（新项目目录绝对路径）和 `name`（业务名称） 保存成果并关联当前
   Session、Workspace 和 Project；名称必须与第 1 步选择的业务名称一致。不要传当前 Workspace、
   `.` 或相对路径。
7. 平台提示当前会话已经属于项目时，停止补救，不重复创建。
8. 保存成功后立刻在新项目目录备好 Git：没有仓库就初始化一个，已有仓库或 remote 时沿用现场
   约定，不重新初始化也不覆盖。这样后面每完成一个阶段都能直接提交，用户不必为此等待。
9. 项目根 `AGENTS.md` 只记录稳定的业务边界、启动和测试方式，保持短小；不要写临时进度。
10. 用业务名称说明保存结果，不把 Project ID、Session ID、目录操作或 Git 细节当作用户交付物。

## 项目维护

用户明确要求重命名、调整目录或更新项目说明时，先检查当前关联和真实 Workspace，再原地完成
必要修改。保留现有文件和 Session 关联；遇到路径冲突、权限或安全边界时停止并如实说明，不覆盖
未知目录。

## 职责边界

本 Skill 不判断是否拆后台任务，不创建看板卡，不调用看板平台工具，也不跟踪 Task 状态。保存
完成后把控制权交还主智能体；若之后的独立工作适合后台协作，由主智能体另行读取 `agent_board`。
