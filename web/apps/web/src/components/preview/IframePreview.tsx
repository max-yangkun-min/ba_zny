export function IframePreview({ url }: { url: string }) {
  return (
    <iframe
      src={url}
      title="URL Preview"
      className="h-full w-full border-0"
      sandbox="allow-scripts allow-same-origin"
    />
  )
}
