"""Build an offline screenshot gallery from the production-browser evidence folder."""
import html
import json
from pathlib import Path
import sys

root = Path(sys.argv[1]).resolve()
images = sorted(root.rglob('*.png'), key=lambda p: (len(p.relative_to(root).parts), str(p)))
figures = []
for path in images:
    name = html.escape(str(path.relative_to(root)))
    figures.append(f'<figure data-name="{name}"><a href="{name}"><img loading="lazy" src="{name}" alt="{name}"></a><figcaption>{name}</figcaption></figure>')
metadata = json.loads((root / 'metadata.json').read_text())
page = '''<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>连接器详情页截图验收</title>
<style>body{background:#18191b;color:#eee;font:15px system-ui;margin:24px}input{padding:12px;width:min(700px,90%);font:inherit}main{display:grid;grid-template-columns:repeat(auto-fit,minmax(330px,1fr));gap:20px}figure{margin:0;background:#25272a;padding:12px;border-radius:12px}img{width:100%;height:420px;object-fit:contain}figcaption{overflow-wrap:anywhere;margin-top:12px;font-size:13px}a{color:inherit}p{color:#bbb}[hidden]{display:none}</style>
<h1>连接器详情页截图验收</h1><p>本轮补拍在前，其他验证截图位于子目录。点击图片查看原图。全部使用本地生产构建和接口夹具。</p>
'''
page += f'<p>产品提交：{html.escape(metadata.get("committedAs", metadata["source"]))} · Chrome {html.escape(metadata["chrome"])} · {len(images)} 张</p>'
page += '<input type="search" placeholder="筛选：notice-collapsed / menu / recommended / help / confirm / 消息推送 / 助手偏好 / category"><p id="count"></p><main>'
page += '\n'.join(figures) + '</main><script>const q=document.querySelector("input"),items=[...document.querySelectorAll("figure")];function filter(){let n=0;for(const item of items){item.hidden=!item.dataset.name.toLowerCase().includes(q.value.toLowerCase());if(!item.hidden)n++}document.querySelector("#count").textContent=`显示 ${n} / ${items.length} 张`}q.addEventListener("input",filter);filter()</script></html>'
(root / 'index.html').write_text(page)
print(f'{len(images)} screenshots: {root / "index.html"}')
