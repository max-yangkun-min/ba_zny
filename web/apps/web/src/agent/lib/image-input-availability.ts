export const IMAGE_INPUT_UNSUPPORTED_MESSAGE = "当前模型暂不支持图片"

export function isImageFile(file: Pick<File, "type" | "name">): boolean {
  return file.type.startsWith("image/") || /\.(avif|bmp|gif|jpe?g|png|svg|webp)$/i.test(file.name)
}

export function getUnsupportedImageFiles(
  files: readonly Pick<File, "type" | "name">[],
  supportsImage: boolean | undefined,
): Pick<File, "type" | "name">[] {
  if (supportsImage !== false) return []
  return files.filter(isImageFile)
}
