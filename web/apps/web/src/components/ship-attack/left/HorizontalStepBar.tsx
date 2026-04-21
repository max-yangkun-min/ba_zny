import { useEffect, useRef } from "react"
import { StepPill } from "../stage-bar/StepPill"
import { useShipAttackStore } from "../store"

export function HorizontalStepBar() {
  const steps = useShipAttackStore((s) => s.steps)
  const selectedStepIndex = useShipAttackStore((s) => s.selectedStepIndex)
  const selectStep = useShipAttackStore((s) => s.selectStep)
  const requestScrollToStep = useShipAttackStore((s) => s.requestScrollToStep)

  const scrollRef = useRef<HTMLDivElement>(null)
  const pillRefs = useRef(new Map<number, HTMLButtonElement>())

  // Auto-scroll selected pill into view (manual scrollLeft to avoid cross-container scroll)
  useEffect(() => {
    if (selectedStepIndex == null) return
    const pill = pillRefs.current.get(selectedStepIndex)
    const container = scrollRef.current
    if (pill && container) {
      const left = pill.offsetLeft - container.clientWidth / 2 + pill.offsetWidth / 2
      container.scrollTo({ left: Math.max(0, left), behavior: "smooth" })
    }
  }, [selectedStepIndex])

  if (steps.length === 0) {
    return null
  }

  return (
    <div
      ref={scrollRef}
      className="flex items-center gap-1.5 overflow-x-auto px-3 py-2 scrollbar-none"
    >
      {steps.map((step, idx) => {
        const isSelected = selectedStepIndex === idx
        const handleClick = () => {
          const target = isSelected ? null : idx
          selectStep(target)
          requestScrollToStep(target)
        }
        return (
          <StepPill
            key={step.stepNumber}
            ref={(el) => {
              if (el) pillRefs.current.set(idx, el)
              else pillRefs.current.delete(idx)
            }}
            step={step}
            selected={isSelected}
            onClick={handleClick}
          />
        )
      })}
    </div>
  )
}
