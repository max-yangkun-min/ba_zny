// home.go：browserd 自带的导航主页（GET /home）。
// 新标签 / 初始页默认打开它，替代空白页。Chrome 与 browserd 同在沙盒内，
// 直接 http://127.0.0.1:<browserd_port>/home 加载，无需外部托管。
package main

import (
	"net/http"
	"strings"
)

// homeURL 返回本 browserd 提供的导航主页地址（Chrome 在同容器内经本机端口访问）。
func homeURL() string {
	port := addr
	if i := strings.LastIndex(port, ":"); i >= 0 {
		port = port[i+1:]
	}
	if port == "" {
		port = "9223"
	}
	return "http://127.0.0.1:" + port + "/home"
}

// isHomeURL 判断某地址是否是导航主页（前端据此把地址栏显示为空）。
func isHomeURL(u string) bool {
	return strings.HasSuffix(u, "/home") && strings.Contains(u, "127.0.0.1")
}

func Home(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = w.Write([]byte(homeHTML))
}

const homeHTML = `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Blade 导航</title>
<style>
  :root {
    --bg1: #eef2f8; --bg2: #f6efe9; --fg: #1f2733; --muted: #8a95a3;
    --card: #ffffff; --line: #e6eaf0; --accent: #2563eb;
  }
  @media (prefers-color-scheme: dark) {
    :root { --bg1: #0f141b; --bg2: #131a17; --fg: #e6ebf2; --muted: #7c8794;
      --card: #1a212b; --line: #2a323d; --accent: #3b82f6; }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; color: var(--fg);
    background: linear-gradient(135deg, var(--bg1), var(--bg2));
    font: 15px/1.5 system-ui, -apple-system, "Segoe UI", "PingFang SC", sans-serif;
    padding: 56px 24px;
  }
  .wrap { max-width: 760px; margin: 0 auto; }
  .brand { display: flex; align-items: center; gap: 10px; margin-bottom: 30px; }
  .brand .logo {
    width: 38px; height: 38px; border-radius: 9px; display: grid; place-items: center;
    background: linear-gradient(135deg, #2563eb, #7c3aed); color: #fff; font-weight: 800; font-size: 18px;
  }
  .brand h1 { font-size: 22px; margin: 0; letter-spacing: -.01em;
    background: linear-gradient(90deg, #2563eb, #7c3aed); -webkit-background-clip: text; background-clip: text; color: transparent; }
  .brand span { color: var(--muted); font-size: 12px; }

  .search { display: flex; gap: 8px; margin: 0 auto 34px; max-width: 620px; }
  .search select, .search input, .search button {
    height: 44px; border: 1px solid var(--line); background: var(--card); color: var(--fg);
    font-size: 15px; border-radius: 10px;
  }
  .search select { padding: 0 8px; }
  .search input { flex: 1; padding: 0 14px; }
  .search input:focus { outline: none; border-color: var(--accent); }
  .search button { padding: 0 22px; border: none; background: var(--accent); color: #fff; font-weight: 600; cursor: pointer; }

  .brand-actions { margin-left: auto; }
  .edit-btn {
    height: 30px; padding: 0 14px; border-radius: 8px; border: 1px solid var(--line);
    background: var(--card); color: var(--fg); font-size: 12.5px; cursor: pointer;
  }
  .edit-btn:hover { border-color: var(--accent); color: var(--accent); }

  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(96px, 1fr)); gap: 14px; }
  .card {
    position: relative; display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 18px 10px;
    background: var(--card); border: 1px solid var(--line); border-radius: 14px; text-decoration: none;
    color: var(--fg); transition: transform .12s, box-shadow .12s, border-color .12s;
  }
  a.card:hover { transform: translateY(-2px); border-color: var(--accent); box-shadow: 0 8px 22px rgba(37,99,235,.12); }
  .ico { width: 40px; height: 40px; border-radius: 10px; display: grid; place-items: center; background: var(--card); border: 1px solid var(--line); overflow: hidden; }
  .ico img { width: 24px; height: 24px; object-fit: contain; }
  .ico-mono { font-size: 16px; font-weight: 700; color: var(--accent); }
  .card span { font-size: 12.5px; color: var(--muted); }

  .del {
    position: absolute; top: -7px; right: -7px; width: 20px; height: 20px; border-radius: 50%;
    background: #ef4444; color: #fff; border: 2px solid var(--bg1); font-size: 13px; line-height: 1;
    display: grid; place-items: center; cursor: pointer; padding: 0;
  }
  .add-card { border-style: dashed; cursor: pointer; color: var(--muted); }
  .add-card:hover { border-color: var(--accent); color: var(--accent); }
  .add-ico { font-size: 20px; font-weight: 700; color: inherit; background: transparent !important; border-style: dashed !important; }

  .modal-overlay {
    position: fixed; inset: 0; background: rgba(15, 20, 27, .45);
    display: none; align-items: center; justify-content: center; z-index: 10;
  }
  .modal-overlay.open { display: flex; }
  .modal {
    width: 320px; background: var(--card); border: 1px solid var(--line); border-radius: 14px;
    padding: 20px; box-shadow: 0 20px 50px rgba(0,0,0,.25);
  }
  .modal h2 { margin: 0 0 16px; font-size: 16px; }
  .modal label { display: block; font-size: 12.5px; color: var(--muted); margin: 12px 0 6px; }
  .modal label:first-of-type { margin-top: 0; }
  .modal input {
    width: 100%; height: 40px; padding: 0 12px; border: 1px solid var(--line); border-radius: 9px;
    background: var(--bg1); color: var(--fg); font-size: 14px;
  }
  .modal input:focus { outline: none; border-color: var(--accent); }
  .modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 20px; }
  .modal-actions button {
    height: 34px; padding: 0 16px; border-radius: 8px; font-size: 13.5px; cursor: pointer;
  }
  .modal-cancel { border: 1px solid var(--line); background: var(--card); color: var(--fg); }
  .modal-confirm { border: none; background: var(--accent); color: #fff; font-weight: 600; }
</style>
</head>
<body>
<div class="wrap">
  <div class="brand">
    <div class="logo">B</div>
    <h1>Blade 导航</h1>
    <div class="brand-actions">
      <button type="button" class="edit-btn" id="editBtn">编辑</button>
    </div>
  </div>

  <form class="search" onsubmit="return go(event)">
    <select id="engine">
      <option value="https://www.baidu.com/s?wd=">百度</option>
      <option value="https://www.google.com/search?q=">Google</option>
      <option value="https://www.bing.com/search?q=">Bing</option>
    </select>
    <input id="q" placeholder="搜索，或输入网址直接回车前往" autofocus>
    <button type="submit">搜索</button>
  </form>

  <div class="grid" id="grid"></div>
</div>

<div class="modal-overlay" id="addOverlay">
  <div class="modal">
    <h2>添加网站</h2>
    <label for="addName">名称</label>
    <input id="addName" placeholder="如「掘金」">
    <label for="addUrl">网址</label>
    <input id="addUrl" placeholder="如 https://juejin.cn">
    <div class="modal-actions">
      <button type="button" class="modal-cancel" id="addCancel">取消</button>
      <button type="button" class="modal-confirm" id="addConfirm">添加</button>
    </div>
  </div>
</div>

<script>
  // 默认站点（图标内嵌 base64，离线也能显示）；用户编辑后的完整列表存 localStorage，
  // 覆盖默认值——删除/新增都在这一份列表上改，重启/换设备不丢（随 Chrome profile 走，
  // 登录态持久化开启时长期保留）。
  const DEFAULT_SITES = [
    { n: "百度", u: "https://www.baidu.com", icon: "data:image/png;base64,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" },
    { n: "哔哩哔哩", u: "https://www.bilibili.com", icon: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAABtElEQVR4nO3XwWrUUBgF4C9xsJuiGwU7fYWCrlS6ddXRvdguXFiqyz6OlboYFfoC1tm57ErEShmfYKaupV2MCOMiNxDTxCZDJoPggcC9f/6cc+7Nf3Nvoul0apHoRG++Fcaxjx4+Ygc/anJfwys8wCG28SufFJc8vIWnuInHGATCOuKD8OyNwLVVlFhm4Equv17DRCq+not36hh4h6MSE9dnED/C2zoGfmKjxMSHEhN/E+8FzguI9Idp+ype4AnWsFxiblac4QQHeJkaSg2s4j3uNCxahi94hFEsGXmb4oLWIZZiPG9ZPMVt7MTYzN0YoIuo4asbuLPYjPSHE8lrSNHFaRNDLMAKxpn+JK2BLOYlXsS9VPYdaA1VDGxIpm0c2o3mR/rD/H4c5fpjybsjmcLuJZyX5f+hV2UGVkrajeT/EzWQrdzvTedXMbAdiEZ41nR+lSJsGrWLcK74byB28ahUZa3Pilu5/lmMz7ngfkFiE1jF61zspCM5o93PBHvmuyNmcRBjD8ctCWbxFXsxJngoOSi2hWPJTE/SVTDCPeziE87nIHoeuHdxN2iKFv13vPDvwG9c3WRfZDqENgAAAABJRU5ErkJggg==" },
    { n: "知乎", u: "https://www.zhihu.com", icon: "data:image/png;base64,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" },
  ];
  const STORE_KEY = "blade_home_sites_v1";

  function loadSites() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      if (Array.isArray(parsed)) return parsed;
    } catch (e) {}
    return DEFAULT_SITES.slice();
  }
  function saveSites() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(sites)); } catch (e) {}
  }
  // 用户新增的站点没有内嵌图标：产物页面本身不能依赖外部 CDN（离线部署要求），
  // 用站点名首字符做纯文字占位图标，不发任何网络请求。
  function monogramFor(name) {
    return (name || "?").trim().slice(0, 1).toUpperCase() || "?";
  }

  let sites = loadSites();
  let editing = false;
  const grid = document.getElementById("grid");
  const editBtn = document.getElementById("editBtn");

  function render() {
    grid.innerHTML = "";
    sites.forEach((s, i) => {
      const a = document.createElement("a");
      a.className = "card";
      a.href = s.u;
      if (editing) a.addEventListener("click", (e) => e.preventDefault());
      // 用 DOM API 而非 innerHTML 拼字符串：站点名/图标来自 localStorage（编辑
      // 模式下用户 prompt 输入可写入任意文本），拼进 HTML 会在 127.0.0.1:9223
      // 这个无鉴权的特权 origin 里执行——同源脚本能直接调 browserd 的 /tabs 等
      // 接口。textContent/img.src 是属性赋值，不会被当 HTML 解析，天然安全。
      const icoSpan = document.createElement("span");
      icoSpan.className = "ico";
      if (s.icon) {
        const img = document.createElement("img");
        img.src = s.icon;
        img.alt = "";
        img.width = 24;
        img.height = 24;
        icoSpan.appendChild(img);
      } else {
        const mono = document.createElement("span");
        mono.className = "ico-mono";
        mono.textContent = monogramFor(s.n);
        icoSpan.appendChild(mono);
      }
      const nameSpan = document.createElement("span");
      nameSpan.textContent = s.n;
      a.appendChild(icoSpan);
      a.appendChild(nameSpan);
      if (editing) {
        const del = document.createElement("button");
        del.type = "button";
        del.className = "del";
        del.textContent = "×";
        del.title = "删除";
        del.addEventListener("click", (e) => {
          e.preventDefault(); e.stopPropagation();
          sites.splice(i, 1);
          saveSites();
          render();
        });
        a.appendChild(del);
      }
      grid.appendChild(a);
    });
    if (editing) {
      const add = document.createElement("div");
      add.className = "card add-card";
      const addIco = document.createElement("span");
      addIco.className = "ico add-ico";
      addIco.textContent = "+";
      const addLabel = document.createElement("span");
      addLabel.textContent = "添加";
      add.appendChild(addIco);
      add.appendChild(addLabel);
      add.addEventListener("click", openAddModal);
      grid.appendChild(add);
    }
    editBtn.textContent = editing ? "完成" : "编辑";
  }

  // 无头 Chrome 经 CDP 镜像给前端看：原生 prompt()/alert() 是浏览器 chrome 级弹窗，
  // 不会出现在页面渲染帧里，且没有客户端处理 Page.javascriptDialogOpening 时会直接
  // 卡住当前标签的 JS 执行——点了跟没反应一样。改用纯页面内 DOM 弹窗，才能被镜像画面
  // 看到、被鼠标点击事件正常操作。
  const addOverlay = document.getElementById("addOverlay");
  const addNameInput = document.getElementById("addName");
  const addUrlInput = document.getElementById("addUrl");

  function openAddModal() {
    addNameInput.value = "";
    addUrlInput.value = "";
    addOverlay.classList.add("open");
    addNameInput.focus();
  }
  function closeAddModal() {
    addOverlay.classList.remove("open");
  }
  function confirmAddSite() {
    const name = addNameInput.value.trim();
    if (!name) { addNameInput.focus(); return; }
    let url = addUrlInput.value.trim();
    if (!url) { addUrlInput.focus(); return; }
    if (!/^[a-z]+:\/\//i.test(url)) url = "https://" + url;
    sites.push({ n: name, u: url, icon: "" });
    saveSites();
    render();
    closeAddModal();
  }
  document.getElementById("addCancel").addEventListener("click", closeAddModal);
  document.getElementById("addConfirm").addEventListener("click", confirmAddSite);
  addOverlay.addEventListener("click", (e) => { if (e.target === addOverlay) closeAddModal(); });
  addUrlInput.addEventListener("keydown", (e) => { if (e.key === "Enter") confirmAddSite(); });
  addNameInput.addEventListener("keydown", (e) => { if (e.key === "Enter") addUrlInput.focus(); });

  editBtn.addEventListener("click", () => { editing = !editing; render(); });
  render();

  function go(e) {
    e.preventDefault();
    const v = document.getElementById("q").value.trim();
    if (!v) return false;
    // 像网址就直接去，否则用选中的搜索引擎
    const looksUrl = /^[a-z]+:\/\//i.test(v) || /^[\w-]+(\.[\w-]+)+(\/.*)?$/.test(v);
    if (looksUrl) {
      location.href = /^[a-z]+:\/\//i.test(v) ? v : "https://" + v;
    } else {
      location.href = document.getElementById("engine").value + encodeURIComponent(v);
    }
    return false;
  }
</script>
</body>
</html>
`
