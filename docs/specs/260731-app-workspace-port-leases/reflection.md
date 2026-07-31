# 实施复盘

## 最终结果

本次实现保持十个端口原样映射，引入草稿/项目作用域的服务端口租约。智能体通过 `blade port acquire <service>` 显式申请端口，并把命令返回的环境变量用于实际启动命令；平台不注入运行时 env 文件，也不包装开发服务器进程。

App Dev 的预览地址不再读取历史裸 URL，而是根据当前 scope 已登记的租约动态解析。右侧收敛为单一“应用”入口，内部保留“应用体验”“测试过程”“访问地址”；原生页面圈选仍由应用体验承载。

## 与初始设计的调整

- 监听检测从 `ss` 改为 `/proc/net/tcp*`，避免依赖沙盒镜像中的额外工具。
- 为刚申请但尚未启动的租约增加 60 秒保护期，并仅在端口池耗尽时回收无监听旧租约。
- Session API 的 `preview_url` 字段继续作为前端传输投影存在，但 App Dev 不再把它当作持久数据来源。
- “测试过程”只在 BrowserMirror 能力可用时出现；旧的 `vibe-access` 前端书签只做界面导航回退，不恢复历史预览兼容。

## 验证

- Python 定向测试：89 passed、27 skipped（PostgreSQL 环境测试在本地无连接时跳过）。
- Python 全量测试：2780 passed、150 skipped；另有 1 个依赖本地 BO 服务鉴权的集成测试因 `127.0.0.1:19000` 返回 401 失败，与本改动无关。
- Go CLI：`go test ./...` 通过。
- Web TypeScript：全 workspace `pnpm typecheck` 通过。
- Web 相关测试：5 个文件、29 个测试通过。
- Web 全量测试：123 passed；另有 1 个既有侧栏测试的 `@/agent` mock 缺少 `useAuthStore` 而失败，与本改动无关。
- Alembic：从上一版本 stamp 后升级到 head 通过。

## 保持在范围外

- 沙盒回收时长与长程任务保活。
- browserd 页面内容圈选能力。
- 历史裸 `preview_url` 迁移。
- daemon runtime 端口租约。
