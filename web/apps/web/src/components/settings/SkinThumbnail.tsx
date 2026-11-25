import { PanelsTopLeft } from "lucide-react"
import { useQuery } from "@tanstack/react-query"
import { getClient } from "@/agent/api/client"

export function SkinThumbnail({ style, userId }: { style: { name: string; title: string; preview: string }; userId: string | undefined }) {
  const { data } = useQuery({
    queryKey: ["style-preview", userId, style.name, style.preview],
    enabled: Boolean(userId && style.preview),
    queryFn: async () => {
      // Use BladeClient so previews use the same account as the style request.
      const response = await getClient().fetch("GET", style.preview)
      if (!response.ok) throw new Error("预览暂时不可用")
      const blob = await response.blob()
      return new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(new Error("预览暂时不可用"))
        reader.readAsDataURL(blob)
      })
    },
    staleTime: Number.POSITIVE_INFINITY,
  })
  return data ? <img src={data} alt={`${style.title}预览`} className="aspect-video w-full rounded-md border border-border object-cover" />
    : <div aria-hidden="true" className="grid aspect-video place-items-center rounded-md border border-border bg-muted">
      <PanelsTopLeft className="size-5 text-foreground/70" />
    </div>
}
