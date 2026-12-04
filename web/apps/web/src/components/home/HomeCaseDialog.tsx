import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { CaseDemoPlayer } from "@blade-hq/agent-react"
import { Button } from "@blade-hq/ui/components/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@blade-hq/ui/components/dialog"
import { caseDetailKey, readCase, type HomeCase } from "@/agent/api/home-cases"
import { getAuthedUrl } from "@/agent/api/client"
import { CaseCover } from "./CaseCover"

export default function HomeCaseDialog({ item, onClose, onUse }: {
  item: HomeCase
  onClose: () => void
  onUse: (item: HomeCase) => void
}) {
  const [playing, setPlaying] = useState(false)
  const { data, isError, refetch } = useQuery({
    queryKey: caseDetailKey(item.id),
    queryFn: ({ signal }) => readCase(item.id, signal),
    enabled: playing,
  })
  return <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
    <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle>{item.name}</DialogTitle>
        <DialogDescription>{item.description || "使用案例"}</DialogDescription>
      </DialogHeader>
      {playing ? (
        data ? <CaseDemoPlayer key={item.id} events={data.events} /> :
          isError ? <Button variant="outline" onClick={() => void refetch()}>演示加载失败，点击重试</Button> :
            <p className="py-4 text-sm text-muted-foreground">正在加载演示</p>
      ) : <CaseCover item={item} className="h-36 rounded-lg" />}
      <div className="space-y-2">
        <h3 className="text-sm font-medium">提示词</h3>
        <p className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-sm">{item.prompt}</p>
      </div>
      {item.files.length > 0 && <div className="space-y-2">
        <h3 className="text-sm font-medium">成果文件</h3>
        <ul className="space-y-1">
          {item.files.map((file, index) => {
            const href = getAuthedUrl(`/api/home/cases/${encodeURIComponent(item.id)}/files/${index}`)
            return <li key={href}><a href={href} target="_blank" rel="noreferrer" className="break-all text-sm text-primary underline">{file.name}</a></li>
          })}
        </ul>
      </div>}
      <DialogFooter>
        {item.has_process && !playing && <Button type="button" variant="outline" onClick={() => setPlaying(true)}>观看演示</Button>}
        {playing && <Button type="button" variant="outline" onClick={() => setPlaying(false)}>返回案例</Button>}
        <Button type="button" onClick={() => { onUse(item); onClose() }}>做同款</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
