---
name: scheduled-work
description: 帮用户安排或管理定时检查和自动工作，通过 PA 自己的定时工具完成。
---

# 定时安排

使用应用提供的 schedule_create/list/get/update/stop/start/renew/delete/runs 工具。
根据业务目标整理可读标题、检查脚本和执行说明。用户不需要回答 shell、cron 或工作目录问题。
脚本在用户沙盒执行：0 不调用模型，非零、超时或无法启动均交给执行助手，执行助手通过 mcp_personal-assistant__send_user_message 交付。
纯定时工作可用 exit 1 唤醒。最密半小时，创建后七天停止；创建后告知首次执行和到期时间。
只执行一次的要求写进执行说明，让执行助手交付后调用 schedule_stop；不承诺严格只启动一次。
只有用户明确要求继续才续开七天；修改和恢复不会延长有效期。
停止和删除只影响未来触发，当前工作继续。完整脚本和原始结果按详情读取。
