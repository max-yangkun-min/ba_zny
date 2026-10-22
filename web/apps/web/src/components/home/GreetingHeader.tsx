import { HomeBrandMark } from "./HomeBrandMark"

export function GreetingHeader() {
  return (
    <header className="flex w-full flex-col items-center text-center">
      <HomeBrandMark className="mb-6" />
      <h1 className="home-greeting-in text-[26px] font-medium leading-[1.45] tracking-wide text-foreground sm:text-[32px]">
        今天有什么工作需要帮忙？
      </h1>
    </header>
  )
}
