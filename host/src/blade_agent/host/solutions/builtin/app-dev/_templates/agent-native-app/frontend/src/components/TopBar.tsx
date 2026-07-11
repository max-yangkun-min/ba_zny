interface TopBarProps {
  sessionId: string | null
  skillStatus: string
  onOpenTokenDialog: () => void
}

export function TopBar({ sessionId, skillStatus, onOpenTokenDialog }: TopBarProps) {
  const isReady = skillStatus === "推演技能就绪"
  const isError = skillStatus === "连接失败"
  const runStatus = isReady ? "推演完成" : isError ? "未连接" : sessionId ? "准备中" : "创建中"

  return (
    <div className="flex h-[54px] shrink-0 items-center justify-between border-b border-black bg-[#161a20] px-[18px]">
      <div className="flex items-center gap-3">
        <div className="flex h-[26px] w-[26px] items-center justify-center rounded-[5px] bg-[#2563c9] font-mono text-[13px] font-bold text-white">
          态
        </div>
        <div className="flex flex-col leading-tight">
          <div className="text-[13px] font-bold text-[#f2f4f8]">
            反舰饱和打击 · 态势推演系统
          </div>
          <div className="font-mono text-[10.5px] tracking-wide text-[#7e8896]">
            智能体原生 · 全程由智能体驱动
          </div>
        </div>
      </div>
      <div className="flex items-center gap-2.5 text-[11px]">
        <div className="flex items-center gap-[7px] rounded-full border border-[#2e353f] bg-[#21262e] px-[11px] py-1 font-mono text-[#aeb7c2]">
          会话 <span className="text-[#e7ebf1]">{sessionId ? sessionId.slice(0, 8) : "创建中"}</span>
        </div>
        <div className="flex items-center gap-[7px] rounded-full border border-[#2e353f] bg-[#21262e] px-[11px] py-1 font-mono text-[#aeb7c2]">
          技能 <span className="text-[#e7ebf1]">{skillStatus}</span>
        </div>
        <div
          className={`flex items-center gap-[7px] rounded-full border px-[11px] py-1 font-semibold ${
            isReady
              ? "border-[#1f5232] bg-[#16321f] text-[#5fce8e]"
              : isError
                ? "border-[#5f2323] bg-[#321919] text-[#f28b8b]"
                : "border-[#3a4250] bg-[#21262e] text-[#aeb7c2]"
          }`}
        >
          <span
            className={`h-[7px] w-[7px] rounded-full ${
              isReady
                ? "bg-[#34d27c] shadow-[0_0_0_3px_rgba(52,210,124,0.18)]"
                : isError
                  ? "bg-[#ef4444] shadow-[0_0_0_3px_rgba(239,68,68,0.14)]"
                  : "bg-[#9aa4b2]"
            }`}
          />
          {runStatus}
        </div>
        <button
          type="button"
          onClick={onOpenTokenDialog}
          title="配置访问令牌"
          className="flex items-center gap-[6px] rounded-full border border-[#2e353f] bg-[#21262e] px-[11px] py-1 font-mono text-[#aeb7c2] transition-colors hover:border-[#2563c9] hover:text-[#e7ebf1]"
        >
          令牌
        </button>
      </div>
    </div>
  )
}
