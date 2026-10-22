# 项目归档导入与导出的安全收尾

基线：`1f07be12e`。本期统一修复归档预览未鉴权、导入失败残留、同步导入阻塞事件循环和遗弃导出包不回收四个问题。保持现有归档格式、目录合并及返回字段；不修改会话 zip 导入、聊天协议和沙盒运行边界，不增加依赖或环境变量。

## 约定与实现

- 预览必须登录。预览与正式导入共用有限归档读取：直接使用上传文件，不复制整包到内存；限制压缩大小、解压大小、成员数与单份 JSON 元数据。越限明确返回 413，非法格式或元数据返回 400。
- 两个接口的同步处理均离开事件循环。复用 `run_sync_cancellation_safe` 等待后台线程结束后再传播取消，避免请求关闭上传文件时线程仍在读取。
- 所有额外目录在创建项目前校验。导入的数据库记录、创建的会话和文件修改通过局部回滚统一收尾；已有目标文件修改前备份，失败后恢复，不能删除整个已有用户目录。文件覆盖前将原内容备份到本次操作的临时目录，以 ExitStack 按写入顺序反向恢复文件并删除新增会话与项目；回滚自身失败时保留备份并记录路径。没有跨服务持久事务；进程被强杀或磁盘在回滚时仍故障不属于原子保证，异常必须留日志，不宣称已自动恢复。
- 导出归档使用固定专用临时目录；到期由独立后台清理回收，包括 worker 重启前留下的文件。多 worker 下只由 daemon worker 扫描，文件以发布时间计龄；生成中的 `.partial` 文件持有 OS 文件锁，清理跳过仍持锁的文件，过期且失锁的中断产物可以回收。下载保持一次性令牌语义。

## 覆盖面

入口是 `agent_board.py` 的 preview/import/export/download；同步工具是 `_project_import_export.py`；后台清理由 `app.py` 生命周期接线。Web `ProjectImportExport.tsx` 已通过带 bearer 的客户端调用预览和导入，不需更改。既有快照、目录映射与会话关联测试一起验证。REST 字段不变，无 Socket.IO 或 SDK 类型变更。

## 验收

1. 未登录预览返回 401；越限归档返回 413，格式错误返回 400，预览和正式导入相同。
2. 无效额外路径在创建项目前拒绝；后续记录或文件失败后，新增项目、会话及文件不存在，旧文件仍为原内容。
3. 处理大归档时同一 event loop 的其他协程仍可运行；取消不会提前关闭线程使用的上传文件。
4. 未下载的过期包和重启遗留包被回收；新包、生成中的包和非本功能文件不受影响。
5. 既有目录映射、会话快照及看板从属关系测试通过。

证据在实现后补充，不以本地通过代替真实 PostgreSQL/多 worker 验收。

## 验收记录

- `uv run --no-sync pytest -q -n 4 --dist loadfile --timeout=30 tests/test_project_archive_safety.py tests/test_project_import_local_git_events.py tests/test_project_import_session_workspace.py tests/test_project_import_workspace_dir_collision.py tests/test_project_export_skip_unreadable.py`：49 passed（10.87s）。
- `uv run --no-sync pyright core/src/ server/src/`：0 errors。相关改动文件 `ruff check` 和 `git diff --check` 通过。
- 未登录预览 401、四类上限、隐藏 PAX、size 覆盖与提前拒绝 GNU 稀疏映射与负数大小、畸形归档、真实会话清除与旧文件恢复、回滚失败保留备份、取消等待线程和实际导出包完整发布均有回归验证。
- 回收测试包含过期成品、丢失令牌的文件、孤立 `.partial`、持锁活动文件、新包与无关文件。
- 没有新增依赖、环境变量或兼容分支。没有做真实 PostgreSQL、多 worker、Windows 或沙盒联调；没有宣称进程强杀下的跨服务原子事务。

归档安全测试另在 Python 3.12.3 上定向通过；扩展头夹具使用标准 PAX writer 生成有效归档，不依赖畸形头的解析先后顺序。

Ubuntu 24.04 的 Python 3.12.3 将头部解析下沉到 `_frombuf`，覆盖公开 `frombuf` 不会拦截实际读取；因此所有原始头检查统一放在 `_proc_member`（分发扩展头正文之前）。使用相同 Ubuntu/Python 的独立容器确认：有效 PAX writer 产物与畸形扩展头均返回 413。最终局部改动后，49 个定向用例再次通过（15.33s），完整 pyright 仍为零错误。
