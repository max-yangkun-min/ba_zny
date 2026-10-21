package main

import (
	"encoding/base64"
	"encoding/json"
	"html/template"
	"net/http"
	"regexp"
	"strings"
	"sync/atomic"
	"time"
)

type homeConfig struct {
	Title      string `json:"title"`
	Message    string `json:"message"`
	FontSize   int    `json:"font_size"`
	Background string `json:"background"`
	Color      string `json:"color"`
}

var currentHome atomic.Pointer[homeConfig]
var homeColor = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)
var homeTemplate = template.Must(template.New("home").Parse(`<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>{{.Title}}</title></head><body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:{{.Background}};color:{{.Color}};font:{{.FontSize}}px/1.5 sans-serif;white-space:pre-wrap"><div>{{.Message}}</div></body></html>`))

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
func isHomeURL(u string) bool {
	return u == homeURL()
}

// Only called inside the authenticated middleware. No browser-supplied HTML or CSS is accepted.
func withHomeConfig(next http.Handler, refresh func()) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw := r.Header.Get("X-Blade-Browser-Home")
		if raw == "reset" {
			if currentHome.Swap(nil) != nil {
				refresh()
			}
		}
		if len(raw) > 0 && len(raw) <= 16384 && raw != "reset" {
			if body, err := base64.StdEncoding.DecodeString(raw); err == nil {
				var cfg homeConfig
				if json.Unmarshal(body, &cfg) == nil && cfg.Title != "" && len([]rune(cfg.Title)) <= 200 && len([]rune(cfg.Message)) <= 2000 && cfg.FontSize >= 12 && cfg.FontSize <= 72 && homeColor.MatchString(cfg.Background) && homeColor.MatchString(cfg.Color) {
					previous := currentHome.Swap(&cfg)
					if previous == nil || *previous != cfg {
						refresh()
					}
				}
			}
		}
		next.ServeHTTP(w, r)
	})
}
func Home(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	cfg := currentHome.Load()
	if cfg == nil {
		_, _ = w.Write([]byte(homeHTML))
		return
	}
	_ = homeTemplate.Execute(w, cfg)
}

// Configuration changes refresh only our initial page, never a business page.
func reloadHomeTabs() {
	go func() {
		pages, ok := listPagesOKBounded(500 * time.Millisecond)
		if !ok {
			return
		}
		for _, page := range pages {
			if !isHomeURL(page.URL) {
				continue
			}
			_ = withTab(page.ID, func(c *cdp) error {
				expected, _ := json.Marshal(homeURL())
				_, err := c.call("Runtime.evaluate", map[string]any{"expression": "if (location.href === " + string(expected) + ") location.reload()"})
				return err
			})
		}

	}()
}

const homeHTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Blade导航页</title>
<style>
  /* 参照 Firefox / Edge 新标签页的「Focused」布局：不放问候语、时钟、装饰性
     分割线这类额外信息，只留搜索和一排快捷方式——克制才是这两家浏览器
     真正好看的原因，不是加更多东西。 */
  /* 色值直接照抄 web/apps/web/src/design-tokens.css，不是另起一套配色。
     那边注释写得很明白：--brand（logo 那个蓝）只用来表达"这是谁"，不跟
     界面语义挂钩，全站唯一带品牌色相的地方就是 logo/头像本身；真正的
     交互强调色是 --primary，浅色下近黑、深色下近白——这也是搜索框聚焦框、
     选中态这些地方该用的颜色，不该用 logo 的蓝。 */
  :root {
    --ground: hsl(60 7% 97%);
    --surface: hsl(0 0% 98%);
    --ink: hsl(43 7% 19%);
    --ink-muted: hsl(45 2% 41%);
    --ink-faint: hsl(60 1% 72%);
    --border: hsl(60 2% 91%);
    --border-strong: hsl(60 1% 84%);
    --accent: hsl(60 2% 10%);
    --accent-ink: hsl(0 0% 100%);
    --danger: hsl(358 68% 46%);
    --brand: hsl(223 100% 54%);
    /* 照抄 design-tokens.css 的 --muted：介于 --ground 和 --surface 之间的
       中性灰，用来给快捷方式图标垫一层磨砂底色——之前图标用 --surface，
       跟页面背景 --ground 色差太小，方块显得单薄没有层次，不像个可点的
       图标。 */
    --muted: hsl(60 3% 94%);
    --shadow: 0 1px 2px rgba(20, 23, 28, 0.04), 0 8px 24px rgba(20, 23, 28, 0.06);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --ground: hsl(0 0% 10%);
      --surface: hsl(0 0% 11%);
      --ink: hsl(0 0% 85%);
      --ink-muted: hsl(0 0% 54%);
      --ink-faint: hsl(0 0% 37%);
      --border: hsl(0 0% 15%);
      --border-strong: hsl(0 0% 21%);
      --accent: hsl(0 0% 95%);
      --accent-ink: hsl(0 0% 10%);
      --danger: hsl(0 80% 70%);
      --brand: hsl(223 100% 66%);
      /* design-tokens.css 深色下 --muted 数值跟 --card 完全一样（都是
         0 0% 11%），拿来做磨砂底色会跟 --surface 完全重合、没有区分度。
         改用同一份 token 表里的 --popover（14%，比背景亮一档）才有层次。 */
      --muted: hsl(0 0% 14%);
      --shadow: 0 1px 2px rgba(0, 0, 0, 0.3), 0 12px 32px rgba(0, 0, 0, 0.35);
    }
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; background: var(--ground); color: var(--ink); }
  body {
    min-height: 100vh;
    font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
    display: flex;
    flex-direction: column;
    align-items: center;
    /* 顶部留白用 clamp(固定值, vh, 固定值) 而不是 justify-content:center。
       之前贴死顶部（固定 40px），面板拖窄拖高时上面挤一坨、下面一大截
       空白；改成绝对居中又矫枉过正——参照 Google 的新标签页，实际是整体
       偏上方一段距离，不是卡在视口正中间，视口很高时绝对居中反而显得
       内容"漂"在很靠下的位置，不自然。clamp 让顶部留白随视口高度变化，
       但两头封顶封底，不会无限拉伸。 */
    padding: clamp(48px, 14vh, 176px) 24px 40px;
  }

  /* 参照 google.com：不设单独的顶部导航条，logo 直接放在搜索框正上方、
     居中——不需要另起一行放品牌名和操作按钮。参照 Firefox：图标不孤零零
     飘着，跟品牌字一起横排成一个整体，才是完整的 logo 组合。图标是矢量
     描摹（potrace 从真实 logo 的透明通道精确描出轮廓，不是手绘猜的多边
     形），渐变色也是从原图实测取样的真实色值和方向——缩放到任何分辨率
     都不会糊。文字同理用系统字体现画，不烤进图里。

     所有尺寸都用 clamp(最小值, 视口相对值, 最大值) 而不是写死的 px——
     Google 新标签页在面板变宽变窄时，logo/搜索框/图标是整体跟着平滑
     缩放的，不是固定不变；之前全用固定 px，面板一拖窄比例就崩了，拖宽
     了元素又显得偏小。clamp 让尺寸随容器宽度在给定区间内连续插值，两头
     封顶，不会缩过头或胀过头。 */
  .logo-hero { display: flex; align-items: center; gap: clamp(8px, calc(5.2px + 0.8vw), 18px); margin-bottom: clamp(18px, 4vw, 32px); }
  .logo-icon { display: block; flex: 0 0 auto; width: clamp(38px, calc(20.6px + 4.96vw), 100px); height: auto; }
  .logo-text { display: flex; flex-direction: column; gap: 3px; }
  /* 字号比例实测自原图：真实 logo 里"领铄智能"这行字的黑色像素高度约是
     "Blade AI"那行的 2.3 倍（80px vs 35px）。直接照这个比例设 font-size
     会让英文小到不像话——中文字形本来就比拉丁大写字母的 cap-height 占
     满更多 em-box，两者不能按黑色像素高度 1:1 折算。按字体常见 cap-height
     比例换算后落在约 1:1.7，中文明显比英文大但英文还站得住。之前反着
     设（英文比中文大）是错的，跟原图对不上。 */
  .logo-en { font-size: clamp(13px, calc(9.9px + 0.88vw), 24px); font-weight: 800; letter-spacing: -0.01em; line-height: 1; color: var(--brand); }
  .logo-cn { font-size: clamp(20px, calc(15.7px + 1.52vw), 40px); font-weight: 800; letter-spacing: 0.02em; line-height: 1; color: var(--ink); }

  .center { width: 100%; max-width: 640px; display: flex; flex-direction: column; align-items: center; }

  /* ---------- 搜索：全页唯一的视觉焦点 ---------- */
  .search {
    width: 100%;
    display: flex; align-items: stretch;
    background: var(--surface); border: 1px solid var(--border-strong); border-radius: 24px;
    box-shadow: var(--shadow);
    /* 不用 overflow:hidden 裁圆角——子元素都是透明背景本来就poke不出边界，
       裁了反而会把引擎下拉菜单（绝对定位在这个容器内）一起裁没。 */
    margin-bottom: clamp(24px, 5vw, 40px);
    transition: border-color .12s;
  }
  .search:focus-within { border-color: var(--accent); }

  /* 引擎选择器：原生 <select> 的下拉列表交给操作系统渲染，字体、圆角、配色都
     接不上页面自己这套视觉——自己拼一个按钮 + 悬浮列表，才能和搜索框长在
     一起，不是贴上去的。 */
  .engine-picker { position: relative; flex: 0 0 auto; }
  .engine-btn {
    appearance: none; -webkit-appearance: none;
    display: flex; align-items: center; gap: 6px;
    height: clamp(36px, calc(29.3px + 1.92vw), 60px); padding: 0 14px 0 20px; border: none; background: transparent;
    color: var(--ink-muted); font: inherit; font-size: clamp(12px, calc(11px + 0.5vw), 16px); font-weight: 600;
    cursor: pointer; border-radius: 24px 0 0 24px;
  }
  .engine-btn:hover { color: var(--ink); }
  .engine-btn .chev { flex: 0 0 auto; color: var(--ink-faint); transition: transform .12s; }
  .engine-picker.open .engine-btn .chev { transform: rotate(180deg); }
  .engine-menu {
    position: absolute; top: calc(100% + 8px); left: 0; min-width: 128px;
    background: var(--surface); border: 1px solid var(--border-strong); border-radius: 12px;
    box-shadow: var(--shadow); padding: 6px; margin: 0; list-style: none;
    opacity: 0; visibility: hidden; transform: translateY(-4px);
    transition: opacity .12s, transform .12s, visibility .12s;
    z-index: 5;
  }
  .engine-picker.open .engine-menu { opacity: 1; visibility: visible; transform: translateY(0); }
  .engine-menu li {
    padding: 9px 12px; border-radius: 7px; font-size: 13.5px; color: var(--ink);
    cursor: pointer; transition: background .1s;
  }
  .engine-menu li:hover { background: var(--ground); }
  .engine-menu li[aria-selected="true"] { color: var(--accent); font-weight: 700; }
  .search .divider { width: 1px; background: var(--border); margin: 12px 0; }
  .search input {
    flex: 1; min-width: 0; border: none; background: transparent; color: var(--ink);
    font-size: clamp(13px, calc(11.6px + 0.4vw), 18px); padding: 0 16px; height: clamp(36px, calc(29.3px + 1.92vw), 60px);
  }
  .search input::placeholder { color: var(--ink-faint); }
  .search input:focus { outline: none; }
  .search button {
    border: none; background: transparent; color: var(--ink-faint);
    padding: 0 20px; cursor: pointer; display: flex; align-items: center; justify-content: center;
    transition: color .12s;
  }
  .search button:hover { color: var(--accent); }

  /* ---------- 快捷方式：单排，够用就好，别铺满 ---------- */
  .grid { display: flex; flex-wrap: wrap; justify-content: center; gap: clamp(12px, calc(6.4px + 1.6vw), 32px) clamp(14px, calc(7.8px + 1.76vw), 36px); width: 100%; }
  /* 卡片是 div，不是 <a>——里面同时要放「点了跳转的链接」和「点了弹菜单的
     按钮」，两个可交互元素不能嵌套在同一个 <a> 里。 */
  .card { position: relative; width: clamp(52px, calc(38.6px + 3.84vw), 100px); }
  .card-link {
    display: flex; flex-direction: column; align-items: center; gap: 8px;
    text-decoration: none; color: var(--ink); width: 100%;
  }
  .tile {
    /* 圆形 + 磨砂灰底，不是方形圆角白底——参照 Chrome 新标签页快捷方式的
       圆形头像式图标，比方块更像"可点的应用入口"。真实网站 favicon 因
       为离线部署拿不到（不能联网抓取），只能退而求其次用文字首字母，
       但形状和底色这两点跟色彩基调无关，可以直接对齐。 */
    width: clamp(36px, calc(25.9px + 2.88vw), 72px); height: clamp(36px, calc(25.9px + 2.88vw), 72px); border-radius: 50%; display: grid; place-items: center;
    background: var(--muted); border: 1px solid var(--border);
    font-size: clamp(13px, calc(10.5px + 0.72vw), 22px); font-weight: 700; color: var(--accent);
    /* body 继承来的 line-height:1.5 会撑出一个比字形高的行框，place-items:
       center 只能把行框居中，字形在行框里本身就不是正中——中文字尤其明显，
       看着像偏了。line-height:1 让行框贴紧字形，才是真居中。 */
    line-height: 1;
    transition: border-color .12s, transform .12s, box-shadow .12s;
  }
  .card-link:hover .tile { border-color: var(--accent); transform: translateY(-1px); box-shadow: var(--shadow); }
  .card .label {
    font-size: clamp(11px, calc(9.9px + 0.32vw), 15px); color: var(--ink-muted); font-weight: 500; text-align: center;
    max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }

  /* 「⋮」常驻在 DOM 里、悬停才现身，参照 Google：不需要单独进「编辑模式」，
     划到哪个格子就能对哪个格子操作。 */
  .menu-btn {
    position: absolute; top: -6px; right: -2px; width: 22px; height: 22px; border-radius: 50%;
    background: var(--surface); border: 1px solid var(--border-strong); color: var(--ink-muted);
    display: grid; place-items: center; cursor: pointer; padding: 0;
    opacity: 0; transform: scale(0.85);
    transition: opacity .12s, transform .12s, border-color .12s, color .12s;
  }
  .card:hover .menu-btn, .menu-btn:focus-visible, .card.menu-open .menu-btn { opacity: 1; transform: scale(1); }
  .menu-btn:hover { border-color: var(--accent); color: var(--accent); }
  .card-menu {
    position: absolute; top: 22px; right: -6px; min-width: 136px;
    background: var(--surface); border: 1px solid var(--border-strong); border-radius: 10px;
    box-shadow: var(--shadow); padding: 6px; margin: 0; list-style: none;
    opacity: 0; visibility: hidden; transform: translateY(-4px);
    transition: opacity .12s, transform .12s, visibility .12s;
    z-index: 6;
  }
  .card.menu-open .card-menu { opacity: 1; visibility: visible; transform: translateY(0); }
  .card-menu li {
    padding: 8px 11px; border-radius: 7px; font-size: 12.5px; color: var(--ink);
    cursor: pointer; transition: background .1s;
  }
  .card-menu li:hover { background: var(--ground); }
  .card-menu li.danger { color: var(--danger); }

  /* ink-faint（极浅的三级灰）在浅色底上基本看不出来，"+"用对比度更高一档
     的 ink-muted。 */
  .add-card .tile { border-style: dashed; color: var(--ink-muted); background: transparent; font-size: clamp(15px, calc(12.5px + 0.72vw), 24px); }
  .add-card:hover .tile { border-color: var(--accent); color: var(--accent); transform: none; box-shadow: none; }

  /* ---------- 弹窗 ---------- */
  .modal-overlay {
    position: fixed; inset: 0; background: rgba(11, 13, 16, .5);
    display: none; align-items: center; justify-content: center; z-index: 10;
  }
  .modal-overlay.open { display: flex; }
  .modal {
    width: 300px; background: var(--surface); border: 1px solid var(--border); border-radius: 14px;
    padding: 18px; box-shadow: var(--shadow);
  }
  .modal h2 { margin: 0 0 14px; font-size: 15px; font-weight: 700; }
  .modal label { display: block; font-size: 12px; color: var(--ink-muted); margin: 10px 0 5px; font-weight: 600; }
  .modal label:first-of-type { margin-top: 0; }
  .modal input {
    width: 100%; height: 38px; padding: 0 11px; border: 1px solid var(--border-strong); border-radius: 8px;
    background: var(--ground); color: var(--ink); font-size: 13.5px;
  }
  .modal input:focus { outline: none; border-color: var(--accent); }
  .modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; }
  .modal-actions button { height: 32px; padding: 0 14px; border-radius: 7px; font-size: 13px; cursor: pointer; font-weight: 600; }
  .modal-cancel { border: 1px solid var(--border-strong); background: var(--surface); color: var(--ink); }
  .modal-confirm { border: none; background: var(--accent); color: var(--accent-ink); }
</style>
</head>
<body>
<div class="logo-hero">
  <svg class="logo-icon" viewBox="0 0 202.108651 190.264053" aria-hidden="true">
    <defs>
      <!-- 渐变方向实测自原图：按水平条带采样颜色，左半段基本稳定在浅蓝
           （#59C0FF~#68C6FF），从中点开始才明显向深蓝过渡到最右侧
           #0C43D0——是左右方向的渐变，不是对角线，之前 x2/y2 都设 1
           画成了 45 度对角线，跟原图对不上。 -->
      <linearGradient id="bladeIconGrad" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0" stop-color="#9AD8FF" />
        <stop offset="1" stop-color="#0038C8" />
      </linearGradient>
    </defs>
    <g transform="translate(-0.166452,191.889842) scale(0.1,-0.1)" fill="url(#bladeIconGrad)">
      <path d="M510 1862 c-274 -728 -504 -1355 -507 -1383 -7 -49 19 -97 62 -115
28 -11 124 -14 529 -14 l495 0 196 -171 c108 -94 200 -167 205 -163 12 13 517
1393 529 1444 12 54 -4 100 -45 127 -26 17 -57 18 -421 18 -348 0 -394 -2
-408 -16 -13 -12 -135 -308 -135 -326 0 -2 92 -3 204 -3 121 0 207 -4 211 -10
8 -13 -44 -132 -96 -222 -24 -41 -76 -107 -119 -150 -126 -127 -253 -173 -508
-185 l-123 -6 30 79 c16 43 93 249 170 457 78 208 139 382 136 387 -3 5 -90
76 -195 159 l-189 150 -21 -57z" />
    </g>
  </svg>
  <div class="logo-text">
    <span class="logo-en">Blade AI</span>
    <span class="logo-cn">领铄智能</span>
  </div>
</div>

<div class="center">
  <form class="search" onsubmit="return go(event)">
    <div class="engine-picker" id="enginePicker">
      <button type="button" class="engine-btn" id="engineBtn" aria-haspopup="listbox" aria-expanded="false">
        <span id="engineLabel">百度</span>
        <svg class="chev" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      <ul class="engine-menu" id="engineMenu" role="listbox" aria-label="搜索引擎">
        <li role="option" aria-selected="true" data-url="https://www.baidu.com/s?wd=">百度</li>
        <li role="option" aria-selected="false" data-url="https://www.google.com/search?q=">Google</li>
        <li role="option" aria-selected="false" data-url="https://www.bing.com/search?q=">Bing</li>
      </ul>
    </div>
    <span class="divider"></span>
    <input id="q" placeholder="搜索，或输入网址直接回车前往" autocomplete="off" autofocus>
    <button type="submit" title="搜索" aria-label="搜索">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="11" cy="11" r="7" />
        <path d="m21 21-4.3-4.3" />
      </svg>
    </button>
  </form>

  <div class="grid" id="grid"></div>
</div>

<div class="modal-overlay" id="addOverlay">
  <div class="modal">
    <h2 id="modalTitle">添加网站</h2>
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
  // 默认站点：用站点名首字符做纯文字占位图标（不内嵌 favicon），产物页面本身
  // 不能依赖外部 CDN（离线部署要求），也不发任何网络请求。
  const DEFAULT_SITES = [
    { n: "百度", u: "https://www.baidu.com" },
    { n: "哔哩哔哩", u: "https://www.bilibili.com" },
    { n: "知乎", u: "https://www.zhihu.com" },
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
  function monogramFor(name) {
    return (name || "?").trim().slice(0, 1).toUpperCase() || "?";
  }

  let sites = loadSites();
  let editingIndex = null; // null = 添加模式，数字 = 正在编辑第几个
  const grid = document.getElementById("grid");

  // 无头 Chrome 经 CDP 镜像给前端看：原生 prompt()/alert() 是浏览器 chrome 级弹窗，
  // 不会出现在页面渲染帧里，且没有客户端处理 Page.javascriptDialogOpening 时会直接
  // 卡住当前标签的 JS 执行——点了跟没反应一样。改用纯页面内 DOM 弹窗，才能被镜像画面
  // 看到、被鼠标点击事件正常操作。
  //
  // 用 DOM API 而非 innerHTML 拼字符串：站点名来自 localStorage（编辑弹窗里用户输入
  // 可写入任意文本），拼进 HTML 会在 127.0.0.1:9223 这个无鉴权的特权 origin 里执行——
  // 同源脚本能直接调 browserd 的 /tabs 等接口。textContent/属性赋值不会被当 HTML
  // 解析，天然安全。
  //
  // 参照 Google：没有单独的「编辑模式」。每个格子右上角常驻一个「⋮」（悬停才现身），
  // 点开是「编辑快捷方式 / 移除」两项，划到哪个格子就能操作哪个，不用先切换到全局
  // 编辑态。
  function render() {
    grid.innerHTML = "";
    sites.forEach((s, i) => {
      const card = document.createElement("div");
      card.className = "card";

      // 卡片是 div，不是 <a>——里面同时要放「点了跳转的链接」和「点了弹菜单的
      // 按钮」，两个可交互元素不能嵌套在同一个 <a> 里。
      const link = document.createElement("a");
      link.className = "card-link";
      link.href = s.u;

      const tile = document.createElement("span");
      tile.className = "tile";
      tile.textContent = monogramFor(s.n);

      const label = document.createElement("span");
      label.className = "label";
      label.textContent = s.n;

      link.appendChild(tile);
      link.appendChild(label);

      const menuBtn = document.createElement("button");
      menuBtn.type = "button";
      menuBtn.className = "menu-btn";
      menuBtn.title = "更多操作";
      menuBtn.setAttribute("aria-label", "「" + s.n + "」的更多操作");
      menuBtn.textContent = "⋮";

      const menu = document.createElement("ul");
      menu.className = "card-menu";

      const editItem = document.createElement("li");
      editItem.textContent = "编辑快捷方式";
      editItem.addEventListener("click", () => {
        closeAllCardMenus();
        openSiteModal(i);
      });

      const removeItem = document.createElement("li");
      removeItem.className = "danger";
      removeItem.textContent = "移除";
      removeItem.addEventListener("click", () => {
        sites.splice(i, 1);
        saveSites();
        render();
      });

      menu.appendChild(editItem);
      menu.appendChild(removeItem);

      menuBtn.addEventListener("click", (e) => {
        e.preventDefault();
        const willOpen = !card.classList.contains("menu-open");
        closeAllCardMenus();
        if (willOpen) card.classList.add("menu-open");
      });

      card.appendChild(link);
      card.appendChild(menuBtn);
      card.appendChild(menu);
      grid.appendChild(card);
    });

    const add = document.createElement("div");
    add.className = "card add-card";
    // 复用 .card-link 的 flex 布局，跟其他卡片走同一套竖排+居中规则——直接把
    // 图标和文字挂在 .card 下、不套这层包装的话，没有 flex 列布局，「添加」
    // 的文字位置会跟别的卡片对不上。
    const addLink = document.createElement("div");
    addLink.className = "card-link";
    const addTile = document.createElement("span");
    addTile.className = "tile";
    addTile.textContent = "+";
    const addLabel = document.createElement("span");
    addLabel.className = "label";
    addLabel.textContent = "添加";
    addLink.appendChild(addTile);
    addLink.appendChild(addLabel);
    add.appendChild(addLink);
    add.addEventListener("click", () => openSiteModal(null));
    grid.appendChild(add);
  }

  function closeAllCardMenus() {
    grid.querySelectorAll(".card.menu-open").forEach((c) => c.classList.remove("menu-open"));
  }
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".card")) closeAllCardMenus();
  });

  const addOverlay = document.getElementById("addOverlay");
  const modalTitle = document.getElementById("modalTitle");
  const addNameInput = document.getElementById("addName");
  const addUrlInput = document.getElementById("addUrl");
  const addConfirmBtn = document.getElementById("addConfirm");

  function openSiteModal(index) {
    editingIndex = index;
    const editingSite = index == null ? null : sites[index];
    modalTitle.textContent = editingSite ? "编辑快捷方式" : "添加网站";
    addConfirmBtn.textContent = editingSite ? "保存" : "添加";
    addNameInput.value = editingSite ? editingSite.n : "";
    addUrlInput.value = editingSite ? editingSite.u : "";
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
    if (editingIndex == null) {
      sites.push({ n: name, u: url });
    } else {
      sites[editingIndex] = { n: name, u: url };
    }
    saveSites();
    render();
    closeAddModal();
  }
  document.getElementById("addCancel").addEventListener("click", closeAddModal);
  addConfirmBtn.addEventListener("click", confirmAddSite);
  addOverlay.addEventListener("click", (e) => { if (e.target === addOverlay) closeAddModal(); });
  addUrlInput.addEventListener("keydown", (e) => { if (e.key === "Enter") confirmAddSite(); });
  addNameInput.addEventListener("keydown", (e) => { if (e.key === "Enter") addUrlInput.focus(); });
  render();

  // 引擎选择器：自绘下拉，不用原生 <select>（下拉列表交给操作系统渲染，配色/
  // 圆角/悬停态都接不上页面自己这套视觉）。
  const enginePicker = document.getElementById("enginePicker");
  const engineBtn = document.getElementById("engineBtn");
  const engineLabel = document.getElementById("engineLabel");
  const engineMenu = document.getElementById("engineMenu");
  let engineUrl = engineMenu.querySelector('li[aria-selected="true"]').dataset.url;

  function toggleEngineMenu(open) {
    const next = open ?? !enginePicker.classList.contains("open");
    enginePicker.classList.toggle("open", next);
    engineBtn.setAttribute("aria-expanded", String(next));
  }
  engineBtn.addEventListener("click", () => toggleEngineMenu());
  engineMenu.querySelectorAll("li").forEach((li) => {
    li.addEventListener("click", () => {
      engineMenu.querySelectorAll("li").forEach((o) => o.setAttribute("aria-selected", "false"));
      li.setAttribute("aria-selected", "true");
      engineUrl = li.dataset.url;
      engineLabel.textContent = li.textContent;
      toggleEngineMenu(false);
    });
  });
  document.addEventListener("click", (e) => {
    if (!enginePicker.contains(e.target)) toggleEngineMenu(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { toggleEngineMenu(false); closeAllCardMenus(); }
  });

  function go(e) {
    e.preventDefault();
    const v = document.getElementById("q").value.trim();
    if (!v) return false;
    // 像网址就直接去，否则用选中的搜索引擎
    const looksUrl = /^[a-z]+:\/\//i.test(v) || /^[\w-]+(\.[\w-]+)+(\/.*)?$/.test(v);
    if (looksUrl) {
      location.href = /^[a-z]+:\/\//i.test(v) ? v : "https://" + v;
    } else {
      location.href = engineUrl + encodeURIComponent(v);
    }
    return false;
  }
</script>
</body>
</html>
`
