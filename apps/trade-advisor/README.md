# Trade Advisor

借助 Blade Agent 做股票选股、持仓研判与推荐复盘。基于 stock288-tdx-work 整理，与 Personal Agent 一样使用 React、Node/Fastify 和 SQLite，直接消费仓库内 SDK。现阶段辅助分析，交易由用户自行操作。

## 开发与运行

需要 Node >=22.13、pnpm 和 Python 3.10+。免费行情使用 Python 标准库；通达信功能需另装 `tdxaidata==1.2.2` 并在「数据连接」填写授权。

```bash
cd web
pnpm install --frozen-lockfile
pnpm --filter @agent/trade-advisor dev
```

打开 http://127.0.0.1:21030。开发命令同时启动 Node（21031）、Python 行情网关（8767）和 Vite。首次启动在 `apps/trade-advisor/data/bootstrap.secret` 生成初始化凭证，在页面填入该凭证创建首个管理员。应用登录后在 AI 助手中单独授权 BA，默认连接 https://agent.bladeai.com.cn，可在助手设置修改地址。

```bash
# 从仓库 web 目录运行
pnpm --filter @agent/trade-advisor typecheck
pnpm --filter @agent/trade-advisor test
pnpm --filter @agent/trade-advisor build
pnpm --filter @agent/trade-advisor start
```

构建输出在 `dist/web` 与 `dist/server`。`start` 启动 Node 与 Python，Node 在 http://127.0.0.1:21031 同时提供页面、业务 API、CLI 静态资源与深链。`preview` 仅用于验证生产前端，需要已启动的 Node 后端。本期不提供镜像或发版流程。

## 所有权与数据

- `server/`：Fastify 登录与业务 API，SQLite 用户、会话与业务记录存储；密码异步 scrypt，业务记录 owner 由服务端写入。
- `data/`：`trade-advisor.sqlite`、规则、额度 SQLite、行情缓存与通达信私有配置，禁止入库。
- `scripts/`：独立 Python 行情、分析任务与额度服务；只监听本机，由 Node 转发；Python 通过本机 Node `/api/auth/me` 核验当前用户。
- `src/data-client.ts`：应用业务 API 客户端。BA 接口只通过 `BladeClient`。
- `public/agent/gap_up_cli.py`：安装到 BA 沙盒的业务 CLI。策略 Markdown 直接存 SQLite，不需要文件存储服务。

真实 BA 沙盒必须能访问应用地址，`127.0.0.1` 不能作为远端沙盒的业务地址。真实分析时通过可信网关将 Node 21031 暴露为浏览器与沙盒均可访问的同一地址。当前应用会话 token 会传入 BA 会话供 CLI 取数，须连接可信 BA 服务。行情依赖外部来源；网络或授权不可用时会显式失败，不保证实时数据。

原项目 PocketBase、桌面/Android 打包、部署备份、数据库、缓存与 SDK 压缩包未导入。已有线上数据迁移、券商下单和自动实盘交易不在首期范围。
