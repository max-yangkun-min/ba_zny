# 实施与验收

- [x] 导入 PA、记录来源并接入 workspace，移除 vendor 与独立锁（需求 1、2）。
- [x] 接通独立生产包、Docker 与 Compose，验证真实启动（需求 3）。
- [x] 添加定向 CI 与 agent 上下文入口，验证原有业务回归与消费链（需求 4、5）。
- [x] 核对非目标、提交整体 PR #3495，关联 Closes #3492（需求 6）；线上 review/CI 在该 PR 继续跟进。

- [x] 按独立年月版本 `pa-v*` 增加 PA Release/开发镜像入口、扩展 tag guard、隔离 BA 通知；在根/PA AGENTS.md 与 release Skill 记录策略，完成 actionlint/元数据边界验证（需求 7）。线上 CI/review 继续跟进，未触发真实发布。

具体证据在实现完成后补入 design.md，不将本地通过当作部署成功。
