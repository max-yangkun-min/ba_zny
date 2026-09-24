// 镜像面板专用的全局样式：点击涟漪、工具栏按钮 hover、接管悬浮球。原样随面板一起渲染。
export function BrowserMirrorStyles() {
  return (
    <style>{`
      .bv-ripple{position:absolute;width:14px;height:14px;margin:-7px 0 0 -7px;border-radius:50%;
        border:2px solid #58a6ff;pointer-events:none;animation:bvRip .45s ease-out forwards;}
      @keyframes bvRip{from{transform:scale(.3);opacity:.9}to{transform:scale(2.6);opacity:0}}
      /* toolBtn 是内联样式设的 background/color，普通 class 选择器覆盖不动它——
         hover 态改用 !important，和 app.css 里 .factory-mobile-panel 的覆盖手法一致。
         没有这个，「前往」这类图标按钮鼠标移上去毫无反应，看不出是能点的。 */
      .browser-mirror-tool-btn:hover{background:hsl(var(--muted)) !important;color:hsl(var(--foreground)) !important;}
      /* 接管悬浮球：参考 Manus，默认收起成一个圆点，悬停展开出文字。
         设计过程见 docs/specs/260815-browser-takeover/takeover-button-mockup.html——
         这里的每一处数值/写法都是从那份反复测出来的，改动前先看那份文档。

         几条不直观、踩过坑的点：
         - 不用原生 <button>，用 div + role="button"：原生控件的渲染链路（appearance、
           聚焦框、平台差异）跟自定义的 overflow:hidden + 圆角裁切一直在打架，
           appearance:none 都压不住。
         - .bv-fab 本体 padding:0，横向内边距挪到 .bv-fab-inner 上：overflow:hidden
           只裁切「超出 padding 之外」的内容，padding 本身是可见区域，本体留 padding
           会让收起态图标旁边露出一点点相邻内容。
         - .bv-fab-label 常态是 opacity:0 **加** width:0/min-width:0，不是只有
           opacity:0——不可见不等于不占布局空间，隐形文字照样占着 flex 排列宽度，
           会把居中计算带偏、把图标挤歪。opacity 和 width 都不写 transition，
           是跟随 hover 状态瞬间切换的开关，不是独立于外壳宽度的动画曲线，
           不然会变成「外壳一条节奏、文字另一条节奏」互相打架，观感会很赶。
         - 展开动效曲线 cubic-bezier(.16,1,.3,1)（俗称 easeOutExpo）是把 Manus
           真实产品里那颗接管按钮的展开过程逐帧测出来拟合的，不是拍的。 */
      .bv-fab{position:absolute;right:16px;bottom:16px;height:40px;width:40px;overflow:hidden;
        border-radius:999px;cursor:pointer;text-align:left;background:#fff;color:#14161a;
        box-shadow:0 6px 18px rgba(0,0,0,.35),0 1px 2px rgba(0,0,0,.25);
        transition:width .5s cubic-bezier(.16,1,.3,1),background-color .5s cubic-bezier(.16,1,.3,1),
          color .5s cubic-bezier(.16,1,.3,1);}
      .bv-fab:hover,.bv-fab:focus-visible{width:74px;background:#2f6feb;color:#fff;}
      .bv-fab:focus-visible{outline:2px solid #6ea8ff;outline-offset:3px;}
      .bv-fab:active{background:#2a5fd1;}
      /* 接管中：底色仍是白色，图标变蓝 + 一圈细描边表达"现在是我在开"——不用
         整块纯色去抢画面，力度刚好够一眼看清，又不会在深色画面上显得突兀。 */
      .bv-fab.is-active{width:40px;background:#fff;color:#2f6feb;
        box-shadow:0 6px 18px rgba(0,0,0,.35),0 1px 2px rgba(0,0,0,.25),inset 0 0 0 1.5px #2f6feb;}
      .bv-fab.is-active:hover,.bv-fab.is-active:focus-visible{width:74px;background:#2a5fd1;color:#fff;
        box-shadow:0 6px 18px rgba(0,0,0,.35),0 1px 2px rgba(0,0,0,.25);}
      .bv-fab-inner{display:flex;width:100%;justify-content:center;align-items:center;height:100%;
        padding:0 10px;}
      .bv-fab-icon{flex:0 0 20px;width:20px;height:20px;display:flex;align-items:center;justify-content:center;}
      .bv-fab-icon svg{width:18px;height:18px;display:block;}
      .bv-fab-label{white-space:nowrap;font-size:13.5px;font-weight:500;opacity:0;width:0;
        min-width:0;overflow:hidden;padding-left:0;}
      .bv-fab:hover .bv-fab-label,.bv-fab:focus-visible .bv-fab-label{opacity:1;width:auto;padding-left:3px;}
      @media (prefers-reduced-motion: reduce){.bv-fab{transition:none;}}
    `}</style>
  )
}
