# 实施计划

- [x] 1. 后端：遍历剪枝 + 跳过留痕
  - `import os`、`dataclass`；新增 `_DirAddResult`、`_describe_skipped`
  - `_add_dir_to_tar` 改 `os.walk` 在下钻前剪枝忽略目录，`is_file()` 纳入 `try/except OSError`
  - `_count_files` 同步改 `os.walk` 剪枝，删除不再使用的 `_should_skip`
  - _需求：1、2_

- [x] 2. 后端：聚合报告与反馈
  - `_export_in_thread` 聚合三处 `skipped`/`pruned_dirs`，写入 `export_report.json`
  - `progress`（step=skipped）提示 + `done` 事件携带 `skipped_count`
  - _需求：2、3_

- [x] 3. 前端：跳过反馈
  - `ExportProgress` 加 `skipped_count`；`skippedCount` state
  - `done` 分支：`skipped_count>0` 时保留弹窗并提示，否则维持自动关闭
  - _需求：3_

- [x] 4. 测试
  - `tests/test_project_export_skip_unreadable.py`：剪枝、跳过留痕、符号链接目标、空目录、常量
  - _需求：1、2_
