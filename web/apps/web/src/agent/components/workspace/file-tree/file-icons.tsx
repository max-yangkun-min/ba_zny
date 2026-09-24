import type { ReactNode } from "react"

// ── Distinct SVG icons per file category ──

// Document (default): folded-corner page
const ICO_DOC = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" />
    <polyline points="14 2 14 8 20 8" />
  </svg>
)

// Code: angle brackets
const ICO_CODE = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <polyline points="16 18 22 12 16 6" /><polyline points="8 6 2 12 8 18" />
  </svg>
)

// Spreadsheet / table: grid
const ICO_TABLE = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="3" width="14" height="14" rx="2" /><path d="M3 9h18" /><path d="M3 15h18" /><path d="M9 3v18" />
  </svg>
)

// Presentation: slides
const ICO_SLIDES = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="2" y="3" width="20" height="14" rx="2" /><path d="M8 21h8" /><path d="M12 17v4" />
  </svg>
)

// PDF: document with lines
const ICO_PDF = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" />
    <path d="M8 13h8" /><path d="M8 17h5" />
  </svg>
)

// Image: landscape photo
const ICO_IMAGE = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="3" width="14" height="14" rx="2" /><circle cx="9" cy="9" r="2" /><path d="m21 15-3.09-3.09a2 2 0 0 0-2.82 0L6 21" />
  </svg>
)

// Audio: music note
const ICO_AUDIO = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M9 18V5l12-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="16" r="3" />
  </svg>
)

// Video: film/play
const ICO_VIDEO = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="2" y="2" width="20" height="20" rx="2" /><path d="m10 8 6 4-6 4V8z" />
  </svg>
)

// Archive: zip box
const ICO_ARCHIVE = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="2" y="4" width="20" height="16" rx="2" /><path d="M12 4v16" /><path d="m10 10 4 4" /><path d="m14 10-4 4" />
  </svg>
)

// Config/data: gear/settings
const ICO_CONFIG = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" />
    <circle cx="12" cy="15" r="2" /><path d="M12 11v2" />
  </svg>
)

// Text/markdown: text lines
const ICO_TEXT = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" />
    <path d="M8 13h8" /><path d="M8 17h8" /><path d="M8 9h3" />
  </svg>
)

// Database
const ICO_DB = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <ellipse cx="12" cy="5" rx="9" ry="3" /><path d="M3 5v14a9 3 0 0 0 18 0V5" /><path d="M3 12a9 3 0 0 0 18 0" />
  </svg>
)

// Folder
const ICO_FOLDER = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="currentColor" opacity="0.85">
    <path d="M20 6h-8l-2-2H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2z" />
  </svg>
)

// Design: pen tool
const ICO_DESIGN = (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="m12 19 7-7 3 3-7 7-3-3z" /><path d="m18 13-1.5-7.5L2 2l3.5 14.5L13 18l5-5z" /><path d="m2 2 7.586 7.586" /><circle cx="11" cy="11" r="2" />
  </svg>
)

type IconEntry = { icon: ReactNode; color: string }

const EXT_ICON: Record<string, IconEntry> = {}

// Helper to register multiple extensions
function reg(exts: string[], icon: ReactNode, color: string) {
  for (const ext of exts) EXT_ICON[ext] = { icon, color }
}

// Code
reg(["py"], ICO_CODE, "text-[hsl(210,70%,58%)]")
reg(["js", "jsx"], ICO_CODE, "text-[hsl(48,90%,50%)]")
reg(["ts", "tsx"], ICO_CODE, "text-[hsl(210,80%,55%)]")
reg(["go"], ICO_CODE, "text-[hsl(195,70%,50%)]")
reg(["rs"], ICO_CODE, "text-[hsl(25,80%,55%)]")
reg(["java", "kt"], ICO_CODE, "text-[hsl(20,85%,52%)]")
reg(["rb"], ICO_CODE, "text-[hsl(0,70%,55%)]")
reg(["c", "cpp", "h", "hpp"], ICO_CODE, "text-[hsl(210,60%,55%)]")
reg(["cs"], ICO_CODE, "text-[hsl(265,55%,55%)]")
reg(["swift"], ICO_CODE, "text-[hsl(20,90%,55%)]")
reg(["html"], ICO_CODE, "text-[hsl(15,85%,55%)]")
reg(["css", "scss"], ICO_CODE, "text-[hsl(210,70%,55%)]")
reg(["vue"], ICO_CODE, "text-[hsl(153,60%,48%)]")
reg(["svelte"], ICO_CODE, "text-[hsl(15,90%,55%)]")
reg(["php"], ICO_CODE, "text-[hsl(240,40%,58%)]")
reg(["sh", "zsh"], ICO_CODE, "text-muted-foreground")
reg(["sql"], ICO_CODE, "text-[hsl(210,50%,55%)]")

// Config / data
reg(["json", "jsonl", "ndjson"], ICO_CONFIG, "text-[hsl(158,55%,48%)]")
reg(["yaml", "yml", "toml", "ini", "conf", "env", "lock"], ICO_CONFIG, "text-muted-foreground")
reg(["xml"], ICO_CODE, "text-[hsl(25,65%,52%)]")
reg(["db", "sqlite"], ICO_DB, "text-[hsl(210,50%,55%)]")
reg(["parquet"], ICO_DB, "text-[hsl(158,50%,45%)]")

// Office – brand colors
reg(["doc", "docx", "odt", "rtf", "pages"], ICO_TEXT, "text-[hsl(210,65%,52%)]")
reg(["xls", "xlsx", "csv", "tsv", "ods", "numbers"], ICO_TABLE, "text-[hsl(140,55%,42%)]")
reg(["ppt", "pptx", "odp", "key"], ICO_SLIDES, "text-[hsl(15,80%,52%)]")
reg(["pdf"], ICO_PDF, "text-[hsl(0,65%,50%)]")

// Text / markdown
reg(["md", "markdown", "txt", "log", "tex", "epub"], ICO_TEXT, "text-muted-foreground")

// Image
reg(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "heic", "heif", "avif", "tif", "tiff", "svg"], ICO_IMAGE, "text-[hsl(280,55%,58%)]")
reg(["psd"], ICO_DESIGN, "text-[hsl(210,60%,55%)]")
reg(["ai"], ICO_DESIGN, "text-[hsl(25,85%,52%)]")
reg(["fig", "sketch", "xd", "blend"], ICO_DESIGN, "text-[hsl(280,50%,55%)]")

// Audio
reg(["mp3", "wav", "flac", "ogg", "aac", "aiff", "m4a", "mid"], ICO_AUDIO, "text-[hsl(330,60%,55%)]")

// Video
reg(["mp4", "mov", "mkv", "avi", "webm", "wmv", "flv", "m4v"], ICO_VIDEO, "text-[hsl(340,65%,52%)]")

// Archive
reg(["zip", "tar", "gz", "rar", "7z", "bz2", "xz", "tgz", "dmg", "iso", "pkg"], ICO_ARCHIVE, "text-[hsl(30,50%,48%)]")

// Font
reg(["ttf", "otf", "woff", "woff2"], ICO_DOC, "text-muted-foreground")

const DEFAULT_ICON: IconEntry = { icon: ICO_DOC, color: "text-muted-foreground" }
const FOLDER_COLOR = "text-[hsl(38,80%,55%)]"

export function getFileIcon(fileName: string): ReactNode {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? ""
  const entry = EXT_ICON[ext] ?? DEFAULT_ICON
  return <span className={`flex size-4 shrink-0 items-center justify-center ${entry.color}`}>{entry.icon}</span>
}

export function getFolderIcon(): ReactNode {
  return <span className={`flex size-4 shrink-0 items-center justify-center ${FOLDER_COLOR}`}>{ICO_FOLDER}</span>
}
