# 实施计划

- [x] 1. 补充 GitHub Workflow 生命周期拆分 spec
  - 编写 requirements、design、tasks
  - 明确 develop / release / sandbox / casdoor 四类镜像职责
  - _需求：1, 2, 3, 4, 5, 6_

- [x] 2. 拆分主应用镜像 workflow
  - 删除旧的 `image-build.yml`
  - 新增 develop workflow
  - 新增 release workflow
  - _需求：1, 2, 5, 6_

- [x] 3. 抽取公共 Docker 构建模板
  - 统一接入 `blade-hq/.github` 提供的 reusable workflow
  - 清理仓库内未实际使用的本地 `_docker-*` 副本
  - 将 develop / release / sandbox / casdoor 接入模板
  - _需求：5_

- [x] 4. 升级 Sandbox 低频发布链路
  - 保留 PR build-only
  - 调整为双架构阿里云发布
  - 支持手动指定类型
  - _需求：3, 5_

- [x] 5. 新增 Casdoor 正式镜像与发布链路
  - 新增 Casdoor Dockerfile
  - 新增 Casdoor workflow
  - 更新本地 compose 使用项目镜像
  - _需求：4, 5, 6_

- [x] 6. 更新关联脚本与配置
  - 更新 `cicd/release_changelog.sh`
  - 清理旧 workflow 引用
  - _需求：2, 6_

- [x] 7. 执行本地验证与发布准备
  - 校验 workflow 语法
  - 验证 Casdoor 镜像可构建
  - 准备提交、推送与 PR
  - _需求：1, 2, 3, 4, 5, 6_
