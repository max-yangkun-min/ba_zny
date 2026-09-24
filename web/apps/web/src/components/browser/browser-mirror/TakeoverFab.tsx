// 接管悬浮球：常驻显示在画面右下角，不是只在暂停时才冒出来——用户需要
// 随时看清当前是谁在开、想接管/交还给 agent 时随时能点。内部状态仍是
// followPaused 这一个全局开关，语义见 useManualControl 里的注释。放在 stageRef 最后
// （画面本体内），不是标签行工具条，这样才贴着画面、常驻可见。
// 键盘事件要 stopPropagation：这颗按钮是 stageRef 的子元素，stageRef
// 自己也在监听 onKeyDown 把按键转发给远端浏览器（onKey），不拦住的话，
// 接管中用 Tab 聚焦到这颗按钮再按 Enter/Space 切换，这次按键会同时被
// 当成一次真实按键转发出去。
// active=true 表示正在接管（手动模式），对应 followPaused。
export function TakeoverFab({
  active,
  onTakeover,
  onRelease,
}: {
  active: boolean
  onTakeover: () => void
  onRelease: () => void
}) {
  return (
    <div
      className={`bv-fab${active ? " is-active" : ""}`}
      // biome-ignore lint/a11y/useSemanticElements: 故意不用原生 <button>——原生控件的渲染链路
      // （appearance、聚焦框、平台差异）跟自定义的 overflow:hidden + 圆角裁切一直在打架，
      // appearance:none 都压不住，实测切成 div + role="button" 才彻底解决。键盘可达性靠
      // tabIndex/onKeyDown 手动补齐，不是漏掉了。
      role="button"
      tabIndex={0}
      aria-label={active ? "退出接管" : "接管浏览器"}
      title={
        active
          ? "你正在接管浏览器，面板不会被 agent 的标签切换拽走。点此退出接管，交还给 agent。"
          : "画面只读，点击/打字不会作用到页面上，agent 操作不会被打断。点此接管才能操作浏览器。"
      }
      onClick={() => (active ? onRelease() : onTakeover())}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault()
          active ? onRelease() : onTakeover()
        }
      }}
    >
      <span className="bv-fab-inner">
        <span className="bv-fab-icon">
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
            <path d="M14 4.1 12 6" />
            <path d="m5.1 8-2.9-.8" />
            <path d="m6 12-1.9 2" />
            <path d="M7.2 2.2 8 5.2" />
            <path d="M9.037 9.69a.498.498 0 0 1 .653-.653l11 4.5a.5.5 0 0 1-.074.949l-4.349 1.041a1 1 0 0 0-.74.739l-1.04 4.35a.5.5 0 0 1-.95.074z" />
          </svg>
        </span>
        <span className="bv-fab-label">{active ? "退出" : "接管"}</span>
      </span>
    </div>
  )
}
