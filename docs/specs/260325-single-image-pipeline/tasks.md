# 实施计划

- [x] 1. 补充单镜像流水线 spec 文档
  - 编写 requirements、design、tasks
  - 标明旧方案需要清理的文件范围
  - _需求：1, 7_

- [x] 2. 重写运行时入口以支持后端托管前端
  - 在后端应用中挂载前端静态目录
  - 为 SPA 路由提供 fallback
  - _需求：2_

- [x] 3. 实现持久化 `frontend_config` 接口
  - 增加 GET/PUT/DELETE/OPTIONS 路由
  - 增加路径校验与可配置数据目录
  - _需求：3_

- [x] 4. 重写单镜像 Dockerfile
  - 将前端构建、Python 依赖、运行时合并到同一个多阶段 Dockerfile
  - 删除旧的 backend/web base 与 web app Dockerfile
  - _需求：1, 2, 4_

- [x] 5. 替换 GitHub Actions 流水线
  - 删除旧手动 workflow
  - 新增主分支自动、其它分支手动的 workflow
  - 配置 GHCR 与阿里云双推送
  - _需求：1, 5, 6_

- [x] 6. 更新文档与构建说明
  - 更新 README 与必要的 cicd 文档
  - 说明 `FRONTEND_CONFIG_DIR` 挂载方式
  - _需求：7_

- [ ] 7. 执行格式化与关键校验
  - 运行 Python format/lint
  - 运行 Web lint/typecheck
  - 已运行 `uv run ruff check`、`uv run pytest tests/test_server_frontend.py`、`pnpm lint`、`pnpm typecheck`
  - 已尝试 `docker build`，但本地 Docker daemon 不可用；额外通过 manifest 模拟验证了 `uv` 与 `pnpm` 缓存层命令
  - _需求：4, 7_
