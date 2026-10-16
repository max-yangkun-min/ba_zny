# 实现设计

新增 `server/v2-creation-chat.ts`，用 `v2_creation_chats` 与 `v2_creation_turns` 关联现有 generate 任务；账号删除使用外键级联。每一轮使用独立的受限 BA 任务和会话，传入当前草稿及最近8轮真实讨论，逻辑对话在应用侧持续保存，避免复用已撤销的任务凭据。最近上下文裁剪不删除用户可见历史。

接口：GET/POST `/api/creation-chats`；GET `/api/creation-chats/:id`；POST `/api/creation-chats/:id/messages`，正文 `{content,draft_id?,model?,request_id}`，返回创建的任务。GET会话返回 `{id,title,draft_id,turns:[{job_id,content,reply,questions,status,error,created,model,draft_id,change_summary}],active_job_id}`。归属由认证身份确定；输入草稿必须属于本人；活动轮次检查与任务创建处于同一SQLite事务。重复请求仅在同会话同正文、同指定草稿/模型下复用。

模型目录动态读取。默认沿用用户/系统配置；不可用时显示原因，等待用户手动选择“本轮模型”。本轮选择只写任务快照，不修改默认设置或已运行任务。2026-10-15平台目录将原box22列为不可用，用户明确授权仅以deepseek-4.1-flash做真实验收，默认配置保持。

对话任务的提交格式 `{reply:string,questions?:[{question:string,options:string[]}],package?:StrategyPackage,change_summary?:string[]}`；讨论不需要策略包，保存完整包则复用checkPackage、创建新草稿并更新会话引用。先保存结果后更新会话，事务保证取消/撤权不产生迟到草稿。生成提示与context明确优先澄清、允许纯讨论、仅创作不取行情。旧一次性生成接口兼容。

新增 `src/v2/CreationChat.tsx`，编辑器内轮询真实会话、可选澄清和自由输入、停止及原生提问组件；query `chat` 恢复会话，原 `/editor/:id` 草稿入口继续可用。发送前保存当前草稿并冻结，生成期间禁用预览编辑和发布，返回新草稿后在同页更新预览。失败保留输入及重试入口，新对话显式开始。最近8轮用于模型，完整历史保留可查。
