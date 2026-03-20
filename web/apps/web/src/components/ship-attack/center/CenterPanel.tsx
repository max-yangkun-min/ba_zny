import { useSessionStore } from "@agent/core"
import { FileBarChart, FolderOpen } from "lucide-react"
import { useShipAttackStore } from "../store"
import { PhaseArtifacts } from "./PhaseArtifacts"

export function CenterPanel() {
  const sessionId = useSessionStore((s) => s.activeSessionId)
  const phases = useShipAttackStore((s) => s.phases)
  const activePhaseIndex = useShipAttackStore((s) => s.activePhaseIndex)

  if (!sessionId) {
    return (
      <div className="flex h-full flex-col items-center justify-center text-[hsl(var(--muted-foreground))]">
        <FileBarChart size={32} className="mb-2 opacity-40" />
        <span className="text-sm">选择一个成果查看详情</span>
      </div>
    )
  }

  if (phases.length === 0) {
    return (
      <div className="flex h-full flex-col overflow-hidden">
        <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-4 py-2.5">
          <span className="text-sm font-semibold text-[hsl(var(--foreground))]">成果详情</span>
        </div>
        <div className="flex flex-1 flex-col items-center justify-center text-[hsl(var(--muted-foreground))]">
          <FileBarChart size={28} className="mb-2 opacity-40" />
          <span className="text-sm">暂无阶段数据</span>
          <span className="mt-1 text-xs">发送消息后将自动生成阶段分析</span>
        </div>
      </div>
    )
  }

  const activePhase = activePhaseIndex != null ? phases[activePhaseIndex] : null

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-4 py-2.5">
        <span className="text-sm font-semibold text-[hsl(var(--foreground))]">成果详情</span>
      </div>

      {/* Phase info + file list */}
      <div className="flex-1 overflow-y-auto">
        {activePhase ? (
          <div className="flex flex-col gap-3 p-4">
            {/* Phase header */}
            <div className="flex items-center gap-2">
              <span className="flex h-6 w-6 items-center justify-center rounded-full bg-[hsl(var(--primary))] text-xs font-bold text-[hsl(var(--primary-foreground))]">
                {activePhase.phaseNumber}
              </span>
              <span className="text-sm font-medium text-[hsl(var(--foreground))]">
                {activePhase.phaseTitle}
              </span>
              <span
                className={`ml-auto rounded-full px-2 py-0.5 text-[10px] font-medium ${
                  activePhase.status === "done"
                    ? "bg-emerald-100 text-emerald-700"
                    : activePhase.status === "in_progress"
                      ? "bg-blue-100 text-blue-700"
                      : activePhase.status === "failed"
                        ? "bg-red-100 text-red-700"
                        : "bg-gray-100 text-gray-500"
                }`}
              >
                {activePhase.status === "done"
                  ? "已完成"
                  : activePhase.status === "in_progress"
                    ? "进行中"
                    : activePhase.status === "failed"
                      ? "失败"
                      : "待执行"}
              </span>
            </div>

            {/* Inline artifacts */}
            <PhaseArtifacts phase={activePhase} sessionId={sessionId} />
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center py-16 text-[hsl(var(--muted-foreground))]">
            <FolderOpen size={28} className="mb-2 opacity-40" />
            <span className="text-sm">点击阶段条查看文件</span>
          </div>
        )}
      </div>
    </div>
  )
}
