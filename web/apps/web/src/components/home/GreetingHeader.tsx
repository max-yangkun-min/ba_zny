/**
 * 四句问候语必须留在这个数组字面量里，名字也不能改。
 *
 * 标题走衬线（见仓库根 DESIGN.md §3），而衬线字体是按文案子集化的——
 * scripts/build_serif_subset.py 直接正则读这个数组来决定生成哪些字形。
 * 改文案后要重新生成字体，否则浏览器会安静地退回无衬线：不报错、不打日志，
 * 只是那个时段的标题不再是衬线了。local_check.sh 里有 --check 兜底。
 */
import { HomeBrandMark } from "./HomeBrandMark"

const GREETING_MESSAGES = [
  "早上好，需要我帮你处理什么？",
  "下午好，需要我帮你处理什么？",
  "晚上好，需要我帮你处理什么？",
  "夜深了，还在忙吗？",
]

function getGreetingMessage(hour: number) {
  if (hour >= 6 && hour < 12) return GREETING_MESSAGES[0]
  if (hour >= 12 && hour < 18) return GREETING_MESSAGES[1]
  if (hour >= 18 && hour < 24) return GREETING_MESSAGES[2]
  return GREETING_MESSAGES[3]
}

export function GreetingHeader() {
  const greetingMessage = getGreetingMessage(new Date().getHours())

  return (
    <header className="flex w-full flex-col items-center text-center">
      <HomeBrandMark className="mb-5" />
      {/* 字重锁 400：中文宋体一加粗，笔画交叉处就糊成一团。 */}
      <h1 className="home-greeting-in swf-serif text-[28px] font-normal leading-[1.15] text-[hsl(var(--foreground))] sm:text-[36px]">
        {greetingMessage}
      </h1>
    </header>
  )
}
