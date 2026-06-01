# 实施计划

> 目标：优先交付 `/studio/prod_solution` 与 DAG 闭环，并包含历史版本查看/回滚。

- [ ] 1. 产出 `prod_solution` 后端骨架与数据表
  - 新增 `prod_solution`、`prod_solution_dag` 数据表与访问层
  - 增加路由文件并在 app 注册 `/api/prod_solution`
  - _需求：6, 7_

- [ ] 2. 实现方案元数据接口
  - `GET /api/prod_solution`
  - `POST /api/prod_solution`
  - `GET /api/prod_solution/{id}`
  - `PATCH /api/prod_solution/{id}`
  - _需求：2, 6_

- [ ] 3. 实现 DAG 编辑与发布接口
  - `GET /api/prod_solution/dag/{id}`
  - `PUT /api/prod_solution/dag/{id}`（带 `base_version` 乐观锁）
  - `POST /api/prod_solution/dag/{id}/validate`
  - `POST /api/prod_solution/dag/{id}/publish`
  - _需求：3, 6_

- [ ] 4. 实现 DAG 历史版本与回滚接口
  - `GET /api/prod_solution/dag/{id}/versions`
  - `GET /api/prod_solution/dag/{id}/versions/{version}`
  - `POST /api/prod_solution/dag/{id}/rollback`
  - 回滚策略：复制旧版本为新版本，不覆盖历史
  - _需求：4, 5_

- [ ] 5. 新增前端路由与页面壳
  - 在 `App.tsx` 注册 `/studio/prod_solution` 与 `/studio/prod_solution/:prodSolutionId`
  - 创建左右布局页面，左侧含“方案/智能体/技能”入口
  - “智能体/技能”展示建设中状态
  - _需求：1_

- [ ] 6. 完成方案列表页
  - 接入 `prod_solution` 列表查询
  - 支持新建方案与空状态展示
  - 点击列表项跳转 DAG 编辑页
  - _需求：2_

- [ ] 7. 完成 DAG 编辑页（一期最小可用）
  - 接入 DAG 获取与保存
  - 提供保存、校验、发布入口
  - 基础画布交互：节点/连线/缩放/平移
  - _需求：3_

- [ ] 8. 完成历史版本 UI
  - 增加历史版本面板与时间线列表
  - 支持查看某版本只读 DAG
  - 支持“回滚为新版本”并刷新当前视图
  - _需求：4, 5_

- [ ] 9. 测试与文档更新
  - 后端测试覆盖：保存、冲突、历史、回滚
  - 前端测试覆盖：路由、列表、历史交互
  - 运行 `uv run pytest`、`uv run ruff check ...`、`cd web && pnpm lint && pnpm typecheck`
  - _需求：1, 2, 3, 4, 5, 6, 7_
