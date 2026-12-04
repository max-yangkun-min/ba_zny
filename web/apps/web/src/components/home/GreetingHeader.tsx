import { useCopy } from "@/agent/lib/pack-copy"
import { HomeBrandMark } from "./HomeBrandMark"

export function GreetingHeader({ badge }: { badge?: string }) {
  const greeting = useCopy("home.greeting")
  return (
    <header className="flex w-full flex-col items-center text-center">
      <HomeBrandMark className="mb-6" badge={badge} />
      <h1 data-serif-title className="home-greeting-in swf-serif text-[28px] font-normal leading-[1.15] text-foreground sm:text-[36px]">
        {greeting}
      </h1>
    </header>
  )
}
