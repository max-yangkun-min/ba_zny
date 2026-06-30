# 技术设计

## 架构概览

改动集中在 `server/src/blade_agent/server/routes/_project_import_export.py`（后端打包）与 `web/apps/web/src/components/studio/app-dev/ProjectImportExport.tsx`（前端反馈），不涉及协议/存储层。

```
_export_in_thread
  └─ _add_dir_to_tar(project_files)   ┐
  └─ _add_dir_to_tar(sessions/.blade) ├─ 每次返回 _DirAddResult{file_count, skipped, pruned_dirs}
  └─ _add_dir_to_tar(workspace_files) ┘
        ↓ 聚合
  export_report.json 写入 tar 根目录
  done 事件携带 skipped_count
        ↓ SSE
前端：progress 展示「N 个文件已跳过」，skipped_count>0 时弹窗不自动关闭
```

## 关键改动

### 1. 遍历方式：`rglob` → `os.walk` 剪枝（需求 1）

现状 `_add_dir_to_tar` 用 `source_dir.rglob("*")` 把整棵树（含 `node_modules`）全遍历出来，再对**每个文件先 `is_file()` 后 `_should_skip`**——剪枝发生在 stat 之后，所以 `node_modules` 里的坏链接照样被 stat 而崩溃。

改为 `os.walk` + 原地修改 `dirnames`，在下钻前剔除忽略目录：

```python
for root, dirnames, filenames in os.walk(source_dir):
    root_path = Path(root)
    kept = []
    for d in dirnames:
        if d in _EXPORT_IGNORED_DIRS:
            pruned.append(f"{arcname_prefix}/{(root_path / d).relative_to(source_dir).as_posix()}")
        else:
            kept.append(d)
    dirnames[:] = kept   # 阻止 os.walk 进入忽略目录
    for name in sorted(filenames):
        ...
```

效果：`node_modules` 整个不被进入 → 坏链接永不被 stat → 根治本次崩溃，同时省掉遍历巨大依赖树的开销。`_should_skip` / `_count_files` 的文件级过滤逻辑不再需要（`_count_files` 一并改为 `os.walk` 剪枝，消除同类隐患）。

### 2. 跳过 + 留痕（需求 2）

`is_file()` 纳入 `try`，`except` 放宽到 `OSError`（覆盖 `WinError 1920` 这种裸 `OSError`，`FileNotFoundError`/`PermissionError` 本就是其子类）：

```python
try:
    if not file_path.is_file():
        continue
    tf.add(str(file_path), arcname=arcname)
    count += 1
except OSError as exc:
    skipped.append(_describe_skipped(file_path, rel, arcname_prefix, exc))
    continue
```

`_describe_skipped` 用**不跟随链接**的 `is_symlink()`（lstat）与 `os.readlink()` 取链接目标，避免再次触发 1920：

```python
def _describe_skipped(file_path, rel, arcname_prefix, exc):
    rec = {"path": f"{arcname_prefix}/{rel.as_posix()}", "reason": "unreadable", "error": str(exc)}
    try:
        if file_path.is_symlink():
            rec["reason"] = "symlink_unreadable"
            rec["symlink_target"] = os.readlink(file_path)
    except OSError:
        pass
    return rec
```

### 3. 返回值结构 `_DirAddResult`

`_add_dir_to_tar` 返回值从 `int` 改为 dataclass，便于聚合：

```python
@dataclass
class _DirAddResult:
    file_count: int
    skipped: list[dict[str, Any]]
    pruned_dirs: list[str]
```

三个调用点（project_files / sessions / workspace_files）累加 `skipped` 与 `pruned_dirs`，`file_count` 用法不变（仍用于进度文案）。

### 4. 导出报告与反馈（需求 2.3 / 需求 3）

在 `with tarfile.open(...)` 关闭前写入根目录：

```python
_add_json_to_tar(tf, {
    "skipped_files": all_skipped,
    "pruned_dirs": sorted(set(all_pruned)),
    "note": "skipped_files：因无法访问被跳过的文件（常见于容器创建的 Linux 符号链接，"
            "宿主 Windows Python 无法跟随）；pruned_dirs：按规则忽略的目录，可重新安装依赖还原。",
}, f"{root_name}/export_report.json")
```

随后：
- 若 `all_skipped` 非空，`queue.put` 一条 `progress`（step=`skipped`）。
- `done` 事件追加 `skipped_count: len(all_skipped)`。

### 5. 前端（需求 3.3）

- `ExportProgress` 接口加可选 `skipped_count`；新增 `skippedCount` state。
- `done` 分支：照常触发下载与 `setExporting(false)`；`data.skipped_count > 0` 时设置 `skippedCount` 并**不调用 `onClose()`**（保留弹窗 + 提示），否则维持 `onClose()`。
- 渲染一条非阻断提示，引导查看包内 `export_report.json`。

## 需要新增的 import

`_project_import_export.py` 顶部新增 `import os`、`from dataclasses import dataclass`（现已 `from dataclasses import asdict`，合并为 `from dataclasses import asdict, dataclass`）。

## 测试策略

- 新增 `tests/` 单测：构造一个含「正常文件 + `node_modules/` 子目录」的临时树，验证 `_add_dir_to_tar`：
  - `node_modules` 出现在 `pruned_dirs`，其内部文件不计入 `file_count`；
  - 用 monkeypatch 让某文件的 `is_file()` 抛 `OSError("[WinError 1920] ...")`，验证它进入 `skipped` 且不中断、`file_count` 仍统计其余文件。
- 端到端：本机（Windows）对含 `frontend/node_modules` 的项目执行导出，确认不再报错、包内含 `export_report.json`。

## 安全考虑

- `export_report.json` 仅含相对路径与链接目标字符串，不含密钥；`_sanitize_record` 链路不受影响。
- `os.readlink` 仅对已确认 `is_symlink()` 的路径调用，不引入新的越权读取。

## 影响面与兼容性

- `_MANIFEST_VERSION` 不变（manifest 结构未变，仅新增同级 `export_report.json` 文件，导入侧忽略未知文件，无需改导入逻辑）。
- 单文件行数：当前 648 行，改动新增约 30–40 行，远低于 1500 行上限。
