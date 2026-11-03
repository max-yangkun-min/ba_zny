# 验收记录（2026-11-02，226）

环境：226 盒子部署，BA v2612.0.0-beta.67 镜像，box-ba 挂载本分支构建的 `ba` 网关、`web/apps/web/dist`、`host/src` 与 `docker/runtime/blade-agent-go-routes.conf`；沙盒 v0.0.35（Python 3.12.15、python-docx 1.2.0）。账号 demo。验收插件 `tests/fixtures/plugins/docx-opener-demo` 经 BH 发布并安装。

| 场景 | 结果 |
| --- | --- |
| 插件目录返回 `file_openers` | ✅ `docx-opener-demo` 返回 1 项，未声明的插件返回空数组 |
| 新接口由 Go 处理 | ✅ 挂载新路由配置后返回 Go 的 409「插件未在本对话启用」 |
| 文件树打开 docx 出现「打开方式」 | ✅ 首次修复前只匹配 `resource-file`，文件树来源不出现（见下方问题 1），修复后出现「打开方式：预览 ▾」 |
| 切换到插件打开方式 | ✅ 自动启用插件 → `file-openers:open` → 插件界面加载，读取 4 个段落 |
| 编辑并保存 | ✅ 标题追加「（试行）」后保存，宿主重新取版本；沙盒内文件内容已更新 |
| `ui/message` 交给智能体 | ✅ 输入框出现「公文校对演示」附件，用户发送 |
| 智能体写回批注、界面自动刷新 | ✅ 智能体 1 分 2 秒写入 8 条 Word 批注；界面收到新版本后自动重载，按可信度红/黄/绿标注 |
| 保存冲突 | ✅ 打开后在沙盒内修改文件，再用旧版本保存：409「文件在打开后被修改，请重新加载」，原文件保留外部修改，产物留在 `plugin-output/<callID>/` |
| 对话卡片回归 | ✅ 既有 `ui-card-demo` 会话刷新后两张卡片从历史恢复 |

## 实测发现的问题

1. **文件树来源未接入**（已修复，`fix(web): 文件树打开的文件也能选择插件打开方式`）：首版只匹配工具卡片产生的 `resource-file` 目标，用户从文件树打开的文件类型为 `docx` 等，无会话身份。修复后 FilePreviewTab、RightPanel、GIS CenterPanel、SolutionAppWorkspace 都会传入会话 ID。
2. **插件文件授权地址在沙盒内不可达**（#4229，本 PR 部分修复）：授权地址取自 `BLADE_SERVICE_AGENT_URL`，盒子 compose 设为 `127.0.0.1`。已改为回环地址改写成 `host.docker.internal`；跨机 BSS 沙盒读取公开地址仍是遗留项。
3. 验收插件清单缺 `$schema`，BH 拒收（已修复）。

## 未验证

- 移动端、扩展侧栏、PA（一期非目标）。
- 跨机 BSS 沙盒的文件授权（#4229 遗留）。
- 生产 PostgreSQL：本期无表结构或写入变更。

## 审查修复的本地验证（2026-11-02，fo-fix2）

本轮修复：read 返回读取授权时的文件版本；外部通知只更新 latestRevision，成功 read 才推进 baseRevision，save 使用基线并通知工作区消费者；演示编辑器保留脏草稿，由用户确认重载。

- `/opt/homebrew/bin/go test ./ba/internal/host/sessionmcp ./ba/internal/server -run 'Test(FileOpener|Opener|SharedApp|StandaloneApp|AppsUse|RewritePluginFile)' -count=1`：通过，read 响应版本与 open 使用同一算法。
- `/opt/homebrew/bin/go vet ./ba/internal/host/sessionmcp ./ba/internal/server`、`/opt/homebrew/bin/go build ./ba/...`：通过。
- `pnpm -C web typecheck`：全工作区通过；最终调整 memo 后补跑 `pnpm -C web/apps/web typecheck` 通过。
- Web `FileOpenerPreview.test.tsx`、`PreviewPanel.file-openers.test.tsx`：22 条通过，含旧草稿收到外部版本后保存仍带旧基线并被 mock 后端 409 拒绝、重新 read 后使用新基线、未 read/失败 read 不准保存、save 通知及同版本 tool-input 引用不变。
- agent-react `tests/mcp-app-frame.test.tsx`：5 条通过。
- 两个改动的 Web 文件 `biome lint`：通过，无警告。
- `pnpm -C web build`、`pnpm -C web dist:check`：通过；dist 35.2 MB，首屏静态闭包 4.12 MB，首屏无重库。
- `uv run python tests/fixtures/plugins/docx-opener-demo/self_check.py`、`uv run ruff check tests/fixtures/plugins/docx-opener-demo`：通过。自检执行实际 HTML 脚本，覆盖干净时自动重载、脏草稿提示且不重载、手动确认/取消、失败保存结束后的延迟通知。

上述为本地测试和构建证据。本轮未重新部署或执行 226 浏览器/真实 runner 联验，也未验证浏览器冷缓存实际网络请求；不替代上方历史实测或本轮后续联合验收。
