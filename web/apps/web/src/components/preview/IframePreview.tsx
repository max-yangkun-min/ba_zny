interface Props {
  url?: string
  html?: string
}

export function IframePreview({ url, html }: Props) {
  if (html) {
    return (
      <iframe
        srcDoc={html}
        title="HTML Preview"
        className="h-full w-full border-0"
        sandbox="allow-scripts"
      />
    )
  }

  return (
    <iframe
      src={url}
      title="URL Preview"
      className="h-full w-full border-0"
      sandbox="allow-scripts allow-same-origin"
    />
  )
}
