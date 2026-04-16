# 实施计划

- [x] 1. 补充 sandbox 发布补齐 spec
  - 新增 `requirements.md`、`design.md`、`tasks.md`
  - 明确正式发布触发、阿里云发布和飞书通知语义
  - _需求：1, 2, 3, 4, 5_

- [x] 2. 改造 `sandbox-image.yml`
  - 保留 `discover` 与 `workflow_dispatch.inputs.type`
  - 将发布目标从 GHCR 改为阿里云
  - 新增 `prepare-notify` 与 `notify`
  - _需求：1, 2, 3, 4_

- [x] 3. 清理本地 reusable workflow 副本
  - 删除 `.github/workflows/_docker-build-publish.yml`
  - 删除 `.github/workflows/_docker-mirror.yml`
  - 更新 `casdoor-image.yml` 的 `paths`
  - _需求：4_

- [x] 4. 修正文档事实
  - 更新 `260414-github-workflow-lifecycle` 的 requirements/design
  - 明确公共模板来源为 `blade-hq/.github`
  - 明确 sandbox 为“阿里云正式发布 + 飞书通知”
  - _需求：2, 3, 4_

- [x] 5. 验证 workflow 与残留引用
  - 本地 `actionlint` 不可用，改用 Ruby `YAML.load_file` 校验 workflow 语法
  - 搜索 `_docker-*` 与旧 sandbox GHCR 表述残留
  - _需求：2, 3, 4_

- [ ] 6. 向 `blade-hq/.github` 提 issue
  - 记录通知模板和 Docker 构建模板的优化建议
  - 附上减少下游分叉的背景
  - 阻塞：`blade-hq/.github` 已关闭 Issues 与 Discussions，无法直接创建 issue
  - _需求：5_
