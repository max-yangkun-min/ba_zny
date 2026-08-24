"""插件 / 工作流 / Hook 运行时(纯私人资源,来自 Blade Hub 注册表)。

设计:blade_hub/docs/插件工作流Hook重写设计.md §3。模块:
- limits   全部上限
- hub      Hub 客户端(只在后台同步里用)
- fetch    zip 安全解包
- store    会话资源仓 + 账号缓存 + 插件技能投影
- sync     AccountSync 幂等对账
- hooks    hook 发现 + 沙盒执行器
- workflow 工作流发现 + harness + WorkflowRun
"""
