---
name: background_tasks
description: >-
  一件事能独立做完并交付、而你需要同时处理别的事情时，把它交给后台智能体去做；
  负责派发、验收和返工安排。
---

# 后台任务

把能独立完成的工作交给后台智能体，自己继续和用户往下谈。任务和进度显示在对话右侧的
「看板」里，用户看得到。

## 什么时候用

同时满足才值得派：

- 这件事能独立做完并验收，不需要中途再问用户。
- 你手上还有别的事要处理，或者并行确实更快。

用户随口一问、几步就能做完的事，直接做，别开任务。

## 派任务

先调用 `lazy_tool_search`（`query="platform:kanban/create"`），再调用 `lazy_tool_run`：

```json
{"tool":"platform:kanban/create","arguments":{"title":"<标题>","description":"<自包含的任务说明>","assignee_type":"agent","assignee_name":"default"}}
```

不用传项目号——平台会落到当前对话自己的看板上。

卡片是后台智能体唯一能看到的东西，它读不到你和用户的对话。描述里至少写清背景、输入
在哪、约束、要交付什么、怎么算做完。

平台根据项目现场选择独立工作目录或共享目录。结果通知会说明产出位置。

## 等结果

任务跑完平台会主动通知你，不要用 sleep 反复轮询。想看当前情况：

```json
{"tool":"platform:kanban/list","arguments":{}}
```

## 验收

任务结束后平台会把卡片移到「已结束」。先看真实文件和证据，验收通过后可归档：

```json
{"tool":"platform:kanban/update","arguments":{"task_id":123,"status":"archive"}}
```

还需要修改时，写清证据和期望结果，在原卡片继续追问。

方向变了或继续做下去没有意义时可以停掉，停止不会回滚已经产生的修改：

```json
{"tool":"platform:kanban/stop","arguments":{"task_id":123}}
```
