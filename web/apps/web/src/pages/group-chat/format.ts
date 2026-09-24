export interface DirectoryUser {
  id: string
  username: string
  display_name?: string | null
  avatar_url?: string | null
}

export function displayOf(user: DirectoryUser): string {
  return (user.display_name || "").trim() || user.username || user.id
}

export function timeOf(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
