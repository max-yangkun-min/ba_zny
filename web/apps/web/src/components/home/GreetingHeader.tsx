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
    <header className="flex w-full flex-col items-center text-center">
      <div className="space-y-1.5">
        <h1 className="text-[30px] font-semibold tracking-[-0.02em] text-[hsl(var(--foreground))]">{greetingMessage}</h1>
        <p className="text-[15px] text-[hsl(var(--muted-foreground))]">直接描述需求，或从下方场景一键开始</p>
      </div>
    </header>
  )
}
