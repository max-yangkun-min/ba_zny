import { Suspense, useState, type ReactNode } from "react"
import { ChunkErrorBoundary } from "../common/ChunkErrorBoundary"
import type { FileOpeningOption, SessionPreviewFile } from "./file-openers"
import { LazyFileOpenerPreview } from "./preview-loaders"

export function FileOpenerSurface({ file, options, partial = false, unavailablePackages, children }: {
  file: SessionPreviewFile
  options: FileOpeningOption[]
  partial?: boolean
  unavailablePackages?: readonly string[]
  children: ReactNode
}) {
  const [showApp, setShowApp] = useState(false)
  const [opened, setOpened] = useState<FileOpeningOption>()
  // Retain only this file's mounted editor until an authoritative catalog arrives.
  const available = opened && (partial || unavailablePackages?.includes(opened.plugin)) && !options.some(item => item.key === opened.key)
    ? [...options, opened] : options
  return <div className="relative flex h-full flex-col">
    {available.length > 0 && <ChunkErrorBoundary label="打开方式">
      <Suspense fallback={null}>
        <LazyFileOpenerPreview file={file} options={available} onOpened={setOpened} onShowApp={setShowApp} />
      </Suspense>
    </ChunkErrorBoundary>}
    {(!showApp || !available.length) && <div className="min-h-0 flex-1 overflow-auto">{children}</div>}
  </div>
}
