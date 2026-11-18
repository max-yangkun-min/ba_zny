# 主分支验证契约对齐

## 问题与范围

main `c37d570e9` 的手动 CI 暴露五项历史投影类型错误，以及 SDK、prepare/replay 和嵌入式聊天的旧断言。前一晚 `14d4e42a3` 的日志已有类型错误、prepare/replay 和 Code Mode 失败，不能全部归因于 SDK 兼容 PR #4632。对应 issue：#4637。

本期保持已经确认的产品契约，修正类型表达与验证路径，不回退 `raw/log` 兼容协议、不修改 CI 触发策略。

## 修正方式

- `SessionManager.prepare_history_store` 明确返回 `PrepareHistoryStore`，路由通过有签名的方法读取并按实际 store 类型收窄。缓存、文件校验、能力 fallback 和投影算法保持原行为；只读记录参数使用 `Sequence`。
- 当前 SDK 明确订阅 `log`，未指定格式的服务入口仍按 `raw` 转发；测试分别断言两者及显式 `resume=False`，不删除严格参数比对。
- 旧 `skill_editor` 参数先映射 Solution，分组限制仍拒绝；prepare 响应保留 `history_version` 并验证 fingerprint。replay fixture 补齐生产使用的来源会话和注解读取，保留后台线程与落盘顺序断言。
- 嵌入式聊天已默认展示工具步骤，E2E 应验证实际展开状态与工具结果，而不是点击不存在的旧展开按钮。保留桌面、移动、流式/历史一致性及取消后的内容断言。

## 验证

本地复现失败后，按修改范围执行现有 Python、Web 和 E2E 用例、完整 Python 类型检查；改动的生产 Python 模块另做 Cython 编译、加载及相关用例验证。具体命令、提交和结果记录于 PR。业务测试不因纯类型修正新增重复用例，不延长超时或禁用旧测试来取得通过。

本期不部署、不发版、不修改环境 manifest。没有执行完整云端回归；既有失败 run 的通过项也不等于对本期提交重新验收。
