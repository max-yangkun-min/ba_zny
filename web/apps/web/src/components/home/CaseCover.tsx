import { File, FileImage, FileSpreadsheet, FileText, Presentation } from "lucide-react"
import { useState } from "react"
import { getAuthedUrl } from "@/agent/api/client"
import type { HomeCase } from "@/agent/api/home-cases"

const coverTypes = [
  { extensions: ["doc", "docx"], label: "Word", icon: FileText, colors: "bg-blue-100 text-blue-900 dark:bg-blue-950 dark:text-blue-100" },
  { extensions: ["ppt", "pptx"], label: "PPT", icon: Presentation, colors: "bg-orange-100 text-orange-900 dark:bg-orange-950 dark:text-orange-100" },
  { extensions: ["xls", "xlsx", "csv"], label: "Excel", icon: FileSpreadsheet, colors: "bg-green-100 text-green-900 dark:bg-green-950 dark:text-green-100" },
  { extensions: ["pdf"], label: "PDF", icon: FileText, colors: "bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-100" },
  { extensions: ["png", "jpg", "jpeg", "gif", "webp", "svg"], label: "图片", icon: FileImage, colors: "bg-violet-100 text-violet-900 dark:bg-violet-950 dark:text-violet-100" },
]
const other = { label: "其它", icon: File, colors: "bg-muted text-secondary-foreground" }

export function caseCoverType(filename?: string) {
  const extension = filename?.match(/\.([^.]+)$/)?.[1].toLowerCase() ?? ""
  return coverTypes.find((type) => type.extensions.includes(extension)) ?? other
}

export function CaseCover({
  item,
  className = "h-28",
  thumbnail = false,
  preview,
}: {
  item: Pick<HomeCase, "files" | "cover_url">
  className?: string
  thumbnail?: boolean
  preview?: string
}) {
  const type = caseCoverType(item.files?.[0]?.name)
  const Icon = type.icon
  const [failedUrl, setFailedUrl] = useState("")
  const url = preview ?? (item.cover_url
    ? getAuthedUrl(item.cover_url)
    : "")
  const showImage = url !== "" && url !== failedUrl
  return (
    <span aria-hidden="true" className={`relative flex min-w-0 flex-col justify-center overflow-hidden ${showImage ? "bg-muted" : type.colors} ${className} ${thumbnail ? "items-center" : "items-start gap-1 px-3 py-2"}`}>
      {showImage ? (
        <img loading="lazy" src={url} alt="" referrerPolicy="no-referrer" className="absolute inset-0 size-full object-contain" onError={() => setFailedUrl(url)} />
      ) : (
        <>
          <Icon size={thumbnail ? 18 : 22} />
          {!thumbnail && <span className="text-[11px] font-medium">{type.label}</span>}
        </>
      )}
    </span>
  )
}
