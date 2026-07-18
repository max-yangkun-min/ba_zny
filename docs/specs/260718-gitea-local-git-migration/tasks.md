# 实施计划

- [x] 1. 增加项目代码源兼容字段
  - 增加 `code_source` 和 `source_repo_url` ORM、模型与 store 映射
  - 增加 PostgreSQL Alembic 迁移和 SQLite 老字段回填
  - _需求：1、3、4_

- [x] 2. 实现本地 Git 迁移能力
  - 镜像分支和标签，校验 `fsck`、默认分支及 refs SHA
  - 安装 hooks，支持临时仓库原子发布和已有迁移仓库重试
  - 检测 dirty 工作目录且不修改现场
  - _需求：2、3、4、5_

- [x] 3. 实现迁移 API
  - 从认证项目记录和工作目录解析源 URL
  - 安全解析既有凭证，不向前端暴露
  - 完成项目记录与 origin 的补偿切换
  - _需求：1、3、4、5_

- [x] 4. 实现软件工厂迁移按钮
  - 仅为 Gitea 项目展示“迁移到本地代码库”
  - 展示执行中、成功和未提交修改提示
  - _需求：1、5_

- [x] 5. 验证迁移功能
  - 增加 host/store/route 定向测试
  - 运行 Python lint、测试和前端 typecheck/Biome
  - _需求：1、2、3、4、5_
