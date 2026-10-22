# PA 定时任务显式跳过

关联 #3866。原实现将退出码 0 解释为不调用模型，智能体即使读取 Skill 也把“脚本成功”误认为“将启动工作”。用户确认移除该语义，改用显式标记；同时删除 scheduled-work，将使用规范收进工具描述。

## 决策

- 不提供脚本（存储为空字符串）时到点直接委派 PA worker，不调用沙盒。保持现有数据库结构，script/workdir 的 API 输入可省略，默认分别为空字符串和 /root。
- 有脚本时，仅当 exit_code=0、未超时、无执行错误，且 stdout 中存在去除首尾空白后恰好为 SKIPP_THIS_RUN 的完整行，才静默跳过。stdout 截断时不能把被截断的半行误判为完整标记。
- 普通退出0、空输出、正文引用标记、stderr出现标记均启动worker。脚本失败/超时即使曾输出标记也启动worker。
- 只认当前返回内容，不添加旧退出码兼容分支、不改已有任务数据、不续期、不补发历史报告。现有 exit 0 日报升级后自然开始执行。
- 脚本输出作为数据通过既有 Context 附加给worker，流式与历史继续走同一委派/交付路径。停止、重叠、重置、幂等和七天到期行为保持。

## 落点与边界

当前 /api/sandbox/execute 合并两种输出，无法可靠只判断stdout。由 Go 沙盒脚本执行入口直接使用已有BSS Start/Attach流（不经过Python），在合并前单独捕获stdout；REST与SDK新增stdout和stdout_truncated字段，output继续提供合并诊断。stdout截断标记避免把截断边界误当作换行。脚本仍在沙盒内执行，分别限制两个输出通道在BSS缓存前的字节数，不改变普通命令的执行方式。未提供stdout的旧BA不能触发静默，不推断合并输出来源。

PA schedules 只负责业务跳过判定，工具参数和描述说明脚本可选、标记、异常介入、授权、到期/续期、单次停止与交付。主角色只保留工具路由，删除Skill注册与正文。

本次不处理 Redis OOM、来源连接错误（#3867）、UI改版、发版或部署。

## 验收

针对真实误用更新现有 schedules 回归：退出0仍唤醒；成功输出标记才静默；整行/CRLF/空白；正文引用、stderr、失败、超时不跳过；无脚本不执行沙盒；停止已领取检查/重置不变。Go验证stdout/stderr隔离、输出限制和超时；SDK与PA类型检查。使用本地BSS测试服务实际运行Bash验证输出流，不以纯结果mock代替执行链路。相关工具说明和角色引用检查，并记录实际命令结果。

## 本地验证记录

- PA 全量现有测试：171/171 通过（含新增的跳过语义、stderr隔离、截断边界与无脚本及局部修改保留字段回归）。
- PA 与 agent-client 类型检查通过；SDK公共API报告由生成器更新并检查通过。
- Go执行与HTTP入口针对性测试通过：`go test ./internal/runner/execution ./internal/server -run 'TestSandboxScript|TestSandboxExecution' -count=1`。本地gRPC BSS测试服务实际启动Bash，验证stdout/stderr、失败退出码及双通道大输出限制；RPC deadline验证仍通过。
- 线上真实BSS/模型交付未执行：本次未部署，不将本地验证宣称为线上生效。

创建参数的默认值与修改参数分开声明，修改工具只应用显式提交字段，避免改标题时清空script或重置workdir。
