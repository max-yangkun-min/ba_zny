import { Zap } from "lucide-react"

function getGreetingMessage(hour: number) {
  if (hour >= 6 && hour < 12) {
    return "早上好，需要我帮你处理什么？"
  }
  if (hour >= 12 && hour < 18) {
    return "下午好，需要我帮你处理什么？"
  }
  if (hour >= 18 && hour < 24) {
    return "晚上好，需要我帮你处理什么？"
  }
  return "夜深了，还在忙吗？"
}

export function GreetingHeader() {
  const greetingMessage = getGreetingMessage(new Date().getHours())

  return (
    <header className="flex w-full flex-col items-center gap-4 text-center">
      <Zap size={48} className="text-[#A855F7]" aria-hidden="true" />
      <div className="space-y-3">
        <h1 className="text-[28px] font-semibold tracking-tight text-[hsl(var(--foreground))]">{greetingMessage}</h1>
        <p className="text-sm text-[hsl(var(--muted-foreground))]">选择下方场景快速开始，或直接描述你的需求</p>
      </div>
    </header>
  )
}
