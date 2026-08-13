# 实施计划

- [x] 1. 收紧埋点隐私和失败隔离
  - **文件**：`web/apps/web/src/main.tsx`、`web/apps/web/src/agent/lib/analytics.ts`
  - **做什么**：关闭自动 pageview、autocapture、永久 person profile；让 `trackEvent` 吞掉 capture 异常
  - **完成标准**：只发送显式白名单事件；PostHog 不可用或抛错时不影响主流程
  - _需求：5_

- [x] 2. 建立统一场景、运行 ID 和事件定义
  - **文件**：analytics 定义、Chat/软件工厂顶层布局、Socket bridge、必要的服务端领域事件
  - **做什么**：建立 `session_id → surface/project_id` 注册表，贯穿 `chat_run_id`，补齐 started/persisted/completed 分母事件
  - **完成标准**：普通 Chat、软件工厂项目和草稿可稳定区分；同一运行终态不重复上报
  - _需求：1、2、5_

- [x] 3. 实现 follow-up 建议采纳率
  - **文件**：标准 `PostChatFollowupBlock.tsx`、`LiteMessageList.tsx`、`agent-react` 与相关测试
  - **做什么**：建议实际可见时记录展示，用户点击时立即记录采纳；同一页面内重复渲染和同一建议连点需去重
  - **完成标准**：流式与历史打开都可形成一次展示；点击后无论发送、修改或放弃都保留采纳；第一版看板只统计内置 Web
  - _需求：1、2_

- [x] 4. 增加可评价结果判定
  - **文件**：follow-up 生成 schema/提示、`PostChatFollowup` 协议、流式与历史投影及测试
  - **做什么**：生成并传递 `feedback_eligible`，区分任务/阶段性交付结果与中间步骤、等待确认、未完成计划；artifacts 不能单独触发评分
  - **完成标准**：长任务中途停止不默认问评分；阶段性交付可以问；流式与历史得到相同资格；新用户消息后旧入口失效
  - _需求：3_

- [x] 5. 持久化结果评分
  - **文件**：Server 数据模型/迁移/服务/API、会话删除链路、`agent-client`、权限与 API 测试
  - **做什么**：按当前用户、会话和 `assistant_entry_id` 保存或更新评分；校验 completed 且 eligible 的 assistant entry；由服务端推导 `surface/project_id`
  - **完成标准**：同一结果只有一份当前评分；GET 只返回当前用户记录；只读 viewer 不能写；删除会话同步清理；历史加载可回显
  - _需求：3、5_

- [x] 6. 接入 Chat 与软件工厂评分 UI
  - **文件**：标准列表、Lite 列表、`agent-react` 的 follow-up 结果组件及测试
  - **做什么**：只在当前最新且 `feedback_eligible` 的 follow-up 结果区末尾展示评分；评价截至当前的整体工作结果，而非单个 artifact 或仅最新文件
  - **完成标准**：中间步骤、等待输入、失败/中断不展示；用户继续修改后旧入口消失；三处判定语义一致
  - _需求：1、3_

- [x] 7. 记录成果展示与采用信号
  - **文件**：标准/Lite/SDK 成果卡、文件预览/下载、沙盒网站打开路径
  - **做什么**：只针对实际展示的 `final_artifacts` 记录 shown/opened/download_started；可确认响应成功时再记录 download_succeeded
  - **完成标准**：文件、外链和沙盒网站均覆盖；不上传路径、文件名和 URL；失败不记 succeeded
  - _需求：4、5_

- [x] 8. 补齐软件工厂真实漏斗
  - **文件**：软件工厂首页、模板/文件夹/Git/ZIP、草稿恢复、项目深链、预览探测/打开、部署状态同步
  - **做什么**：逐入口补齐 opened/started/saved；区分 preview reachable/opened；发布区分 started 与 Blade OS healthy
  - **完成标准**：所有主入口有稳定分母；上传成功不冒充发布成功；若缺可靠部署终态，第一版不展示发布成功率
  - **第一版说明**：当前没有真实发布请求处理器和可靠 Blade OS 健康终态，因此不发送发布事件，看板也不展示发布成功率；已完成入口、工作开始、项目保存/打开和预览可达/打开闭环
  - _需求：1、4_

- [x] 9. 验证与看板
  - 覆盖流式/历史/断线补数、标准/Lite/SDK、普通 Chat/软件工厂、建议重复点击、长任务中间停顿/阶段性交付/继续修改、PostHog 开关/异常、评分修改/权限/删除清理
  - 校验事件的触发点、成功条件与去重键；建立只包含核心指标的最小看板，不建设通用运营后台
  - 看板定义见 `dashboard.md`；线上 PostHog 项目可按该定义直接建立六张核心指标卡和软件工厂漏斗
  - _需求：1～5_
