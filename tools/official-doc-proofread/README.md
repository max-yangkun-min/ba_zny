# 公文校对编辑器 0.2.3

在本目录执行 `npm ci && npm run build` 可重建内置包中的 editor.html。用 `git diff --exit-code -- ../../builtin/plugins/official-doc-proofread/editor.html` 核对发行文件。第三方声明随运行包交付。

执行 `node editor_check.cjs` 检查编辑器草稿与文件通知。Python 检查使用 BA 开发环境，从仓库根目录运行：

```sh
export PYTHONPATH="$PWD/builtin/plugins/official-doc-proofread"
export PYTHONDONTWRITEBYTECODE=1
for check in self_check style_check draft_check; do
    uv run python "tools/official-doc-proofread/$check.py" || exit 1
done
```

在仓库的 Playwright Chromium 已安装时，运行 `PYTHON=../../.venv/bin/python node iframe_check.cjs` 可验证沙盒内对外部修改的确认和取消。
