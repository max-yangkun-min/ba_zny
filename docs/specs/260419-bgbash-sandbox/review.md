# Codex 硬审结论（v1）

结论：**拒绝**。2 blocker + 4 major。以下是修复后 design 应满足的契约。

## B-1 status.json 原子性 + 单写者（blocker）
- `status.json` **单写者 = supervisor**；host 只读。
- 写入方式：tempfile + `mv -f`（rename 原子）。
- 读取失败不等于任务失败（可能正写中）——host 重试 N 次再判异常。
- Stop 路径不直接写 status.json，只发信号，由 supervisor 捕获后更新终态。

## B-2 supervisor 脚本资产路径（blocker）
- 不得依赖 `importlib.resources.files()` 返回的 `Traversable` 作 bind-mount 路径。
- 方案：在 `host/pyproject.toml` 把 `.sh` 作 package-data 声明；运行时把脚本 `copy` 到 `<session_root>/.blade/supervisor/supervisor.sh`（一个确定的宿主物理路径），再 bind-mount 到容器。PyArmor/wheel/editable 都兼容。

## M-3 trap 只是 best-effort
- 文档描述改为 best-effort，不保证 SIGKILL / OOM / docker rm -f 下触发。
- Host 做 liveness 纠偏：读 status=running 但容器不存在 → 改 failed。
- 纠偏只允许 running→终态，不覆盖已存在的 done/failed。

## M-4 启动失败可见性
- supervisor 作为 detached exec 常驻，**脚本内不再 `nohup &`**。
- 启动后 host **ready 握手**：等待 `status.json` + `pgid` 在 3 秒内出现，否则 raise `SandboxCommError`。
- 这样 docker exec 失败和 supervisor 启动失败都能明确报错。

## M-5 shell_quote 不足以防注入
- supervisor 接口参数化：`start <bg_id> <cwd> <cmd>`；`cwd`、`cmd` 作为独立位置参数。
- 脚本内 `cd -- "$2"` + `exec sh -lc "$3"`，不 `eval`、不做字符串拼接。
- Host 只对 argv 各参数分别做 shell_quote，不拼出 shell 片段。

## M-6 Sandbox.stop vs supervisor 写竞争
- host 兜底仅在「容器已确认删除或不可达」后执行。
- 仅把 `running` → `failed`；存在终态时原样保留。
- 兜底可写 `extra.note=sandbox_stopped` 作附加信息，不覆盖 exit_code。

## m-7 setsid 本地测试
- 脚本行为测试限定 Linux/Docker，macOS 宿主只测 Python 分派。

## m-8 路径暴露给 LLM
- 在 design 的「路径对模型视图」章节写清：LLM 通过 `/workspace/.agent/bg_logs/<id>/log` 读日志；`/var/blade/bg` 仅为内部挂载点。
