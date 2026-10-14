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

先调用 `lazy_tool_inspect`（`tool="platform:kanban/create"`），再调用 `lazy_tool_run`：

```json
{"tool":"platform:kanban/create","arguments":{"title":"<标题>","description":"<自包含的任务说明>","assignee_type":"agent","assignee_name":"default"}}
```

不用传项目号——平台会落到当前对话自己的看板上。

卡片是后台智能体唯一能看到的东西，它读不到你和用户的对话。描述里至少写清背景、输入
在哪、约束、要交付什么、怎么算做完。

后台任务和你共用同一个工作目录，所以它产出的文件你直接就能看到；同一时间只有一个任务
在跑，其余排队。

## 等结果

任务跑完平台会主动通知你，不要用 sleep 反复轮询。想看当前情况：

```json
{"tool":"platform:kanban/list","arguments":{}}
```

## 验收

先看真实文件和证据，通过了再标完成：

```json
{"tool":"platform:kanban/update","arguments":{"task_id":123,"status":"done"}}
```

不通过就写清哪里不对、期望是什么，重新派一张说明更清楚的卡片。

方向变了或继续做下去没有意义时可以停掉，停止不会回滚已经产生的修改：

```json
{"tool":"platform:kanban/stop","arguments":{"task_id":123}}
```
