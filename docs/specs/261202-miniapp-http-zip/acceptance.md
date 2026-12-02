# 验收记录

关联 #4846、PR #4847；实现基线 `28f1679c6`，初次实现 `4b91962a7`，后续提交修正原生表单与密钥路由分派。PR 保持开放，不合并。

## 本地

- `cd web && pnpm install`；提交钩子 `pnpm -r typecheck`：整个 workspace 通过，包含 SDK、Web、扩展和 PA。
- 修改文件 `pnpm exec biome lint …`：通过；SDK `pack-page-bridge.test.ts` / `profile.test.ts` 共26项通过，Web `UnitAdminPanel.test.tsx` 共14项通过。
- `pnpm build`：生产构建通过。
- `cd ba && go test ./internal/pack ./internal/host/pluginconfig ./internal/server`：通过；review 修正后补跑相关用例，记录详见外部报告。
- `go vet ./internal/pack ./internal/host/pluginconfig ./internal/server`、Linux amd64 `CGO_ENABLED=0 go build -trimpath … ./cmd/ba`：通过。
- `make routes`：同步 nginx 入口；不新增 Python 请求路径。

## 226 真实浏览器与服务

BA 从原 `v2612.0.0` 镜像挂载 Go 二进制、生产 Web 和生成的 nginx location，保留其他服务与数据。管理员 `superadmin` 和普通成员 `demo` 使用真实 OAuth cookie，Chrome headless 通过真实界面操作，未 mock BA/身份/SDK/请求。

| 场景 | 观察结果 |
| --- | --- |
| 管理员上传极简搜索 ZIP | 预览显示 LAN 地址、GET 和 `search_token`；确认后安装，开放并保存 |
| 共享密钥 | 填写后仅显示已填写；输入框清空；普通成员访问管理接口403；单位导出无密钥 |
| 成员搜索 | sandbox iframe 的 `http.fetch` 经 Go 请求 226 LAN 模拟服务，展示前10条；链接为文本 |
| 错 token / 清除 token | 页面显示上游401；清除后返回“管理员还没填写 search_token”；恢复后再次搜索成功 |
| 地址与请求头 | 未声明地址及未声明回环地址403；同名 Authorization 覆盖403 |
| 已声明的危险地址 | 临时测试包声明127.0.0.1及169.254.169.254后，真实拨号仍拒绝并返回502；测试包已删除 |
| Mac 风格圆桌 ZIP | 单顶层 Roundtable/、二进制 __MACOSX/ 与 .DS_Store，预览并安装成功；使用 roundtable-mac 名称保留内置命名保护 |
| PostgreSQL | 226 临时 daocloud postgres:17-alpine 上 `TestMiniappSecretsPostgres` 通过真实加密写入、替换、清除，无迁移 |

真实浏览器发现原生表单提交被 sandbox 拦截，样例改为按钮与回车事件，不放宽 sandbox/CSP。Review 发现名称为 secrets 的包删除被后缀判断误拦，改为完整路径分派，并覆盖 miniapp/style 两种删除回归。

完整报告、截图与日志：226 `~/blade-stack/acceptance-miniapp-http/`；本机 `~/baibian-packs/acceptance-miniapp-http/`。回滚：远端 `rollback/rollback.sh`，从原 compose 重建 ba，不回滚业务数据。

## 验证边界

不涉及 I1–I5 的输入、执行、恢复或聊天流式/历史事件，本期不重新验收 runner 会话。未执行全仓 Python、所有平台交付、真实公网第三方服务验收；本期证明的是 LAN 带 token 的搜索服务。未合并 PR。
