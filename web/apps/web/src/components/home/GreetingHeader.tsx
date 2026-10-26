import { HomeBrandMark } from "./HomeBrandMark"

export function GreetingHeader() {
  return (
    <header className="flex w-full flex-col items-center text-center">
      <HomeBrandMark className="mb-6" />
      <h1 data-serif-title className="home-greeting-in swf-serif text-[28px] font-normal leading-[1.15] text-foreground sm:text-[36px]">
        今天有什么工作需要帮忙？
      </h1>
    </header>
  )
}
