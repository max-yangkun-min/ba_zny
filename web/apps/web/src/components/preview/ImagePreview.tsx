export function ImagePreview({ src }: { src: string }) {
  return (
    <div className="flex items-center justify-center p-4">
      <img src={src} alt="Preview" className="max-h-full max-w-full object-contain" />
    </div>
  )
}
