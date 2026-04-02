import { Loader2 } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import * as XLSX from "xlsx-js-style"

interface CellStyle {
  backgroundColor?: string
  color?: string
  fontWeight?: string
  fontStyle?: string
  textDecoration?: string
  textAlign?: string
  verticalAlign?: string
  borderTop?: string
  borderRight?: string
  borderBottom?: string
  borderLeft?: string
}

interface CellData {
  value: string
  rowSpan: number
  colSpan: number
  style: CellStyle
  hidden?: boolean
}

interface SheetData {
  name: string
  cells: CellData[][]
  colWidths: number[]
}

interface Props {
  src: string
  title?: string
}

const DEFAULT_COLUMN_WIDTH_PX = 8.43 * 7
const CELL_DEFAULT_BORDER = "1px solid hsl(var(--border))"

function parseExcelFile(arrayBuffer: ArrayBuffer): SheetData[] {
  const workbook = XLSX.read(arrayBuffer, { type: "array", cellStyles: true })
  const sheetsData: SheetData[] = []

  for (const sheetName of workbook.SheetNames) {
    const worksheet = workbook.Sheets[sheetName]
    if (!worksheet) continue
    const range = XLSX.utils.decode_range(worksheet["!ref"] || "A1")
    const colCount = range.e.c - range.s.c + 1
    const rowCount = range.e.r - range.s.r + 1
    const colWidths: number[] = []
    const cols = worksheet["!cols"] || []

    for (let c = 0; c < colCount; c++) {
      const colInfo = cols[c]
      colWidths.push(((colInfo as { wpx?: number; width?: number })?.wpx || (colInfo as { width?: number })?.width || 8.43) * 7 || DEFAULT_COLUMN_WIDTH_PX)
    }

    const mergeMap = new Map<string, { rowSpan: number; colSpan: number; isMaster: boolean }>()
    const merges = worksheet["!merges"] || []
    for (const merge of merges) {
      const startRow = merge.s.r + 1
      const startCol = merge.s.c + 1
      const endRow = merge.e.r + 1
      const endCol = merge.e.c + 1
      const rowSpan = endRow - startRow + 1
      const colSpan = endCol - startCol + 1
      mergeMap.set(`${startRow}-${startCol}`, { rowSpan, colSpan, isMaster: true })
      for (let r = startRow; r <= endRow; r++) {
        for (let c = startCol; c <= endCol; c++) {
          if (r !== startRow || c !== startCol) {
            mergeMap.set(`${r}-${c}`, { rowSpan: 1, colSpan: 1, isMaster: false })
          }
        }
      }
    }

    const cells: CellData[][] = []
    for (let r = 0; r < Math.max(rowCount, 0); r++) {
      const row: CellData[] = []
      const rowNum = r + 1
      for (let c = 0; c < Math.max(colCount, 0); c++) {
        const colNum = c + 1
        const cellAddress = XLSX.utils.encode_cell({ r, c })
        const cell = worksheet[cellAddress] as XLSX.CellObject | undefined
        const mergeInfo = mergeMap.get(`${rowNum}-${colNum}`)

        if (mergeInfo && !mergeInfo.isMaster) {
          row.push({ value: "", rowSpan: 1, colSpan: 1, style: {}, hidden: true })
          continue
        }

        let value = ""
        let backgroundColor: string | undefined
        let color: string | undefined
        let fontWeight: string | undefined
        let fontStyle: string | undefined
        let textDecoration: string | undefined
        let textAlign: string | undefined
        let verticalAlign: string | undefined
        let borderTop: string | undefined
        let borderRight: string | undefined
        let borderBottom: string | undefined
        let borderLeft: string | undefined

        if (cell) {
          if ((cell as XLSX.CellObject).w !== undefined) {
            value = String((cell as XLSX.CellObject).w)
          } else if ((cell as XLSX.CellObject).v !== undefined) {
            value = String((cell as XLSX.CellObject).v)
          }

          const style = (cell as XLSX.CellObject).s as {
            fgColor?: { rgb?: string }
            bgColor?: { rgb?: string }
            fill?: { fgColor?: { rgb?: string } }
            font?: {
              color?: { rgb?: string }
              bold?: boolean
              italic?: boolean
              underline?: boolean
            }
            alignment?: {
              horizontal?: string
              vertical?: string
            }
            border?: {
              top?: { style?: string; color?: { rgb?: string } }
              right?: { style?: string; color?: { rgb?: string } }
              bottom?: { style?: string; color?: { rgb?: string } }
              left?: { style?: string; color?: { rgb?: string } }
            }
          }

          if (style) {
            if (style.fgColor?.rgb) backgroundColor = `#${style.fgColor.rgb}`
            else if (style.bgColor?.rgb) backgroundColor = `#${style.bgColor.rgb}`
            else if (style.fill?.fgColor?.rgb) backgroundColor = `#${style.fill.fgColor.rgb}`

            if (style.font?.color?.rgb) {
              color = `#${style.font.color.rgb}`
            } else if (backgroundColor) {
              const bgHex = backgroundColor.replace("#", "")
              const rVal = Number.parseInt(bgHex.substring(0, 2), 16)
              const gVal = Number.parseInt(bgHex.substring(2, 4), 16)
              const bVal = Number.parseInt(bgHex.substring(4, 6), 16)
              const luminance = (0.299 * rVal + 0.587 * gVal + 0.114 * bVal) / 255
              if (luminance < 0.5) color = "#FFFFFF"
            }

            if (style.font?.bold) fontWeight = "bold"
            if (style.font?.italic) fontStyle = "italic"
            if (style.font?.underline) textDecoration = "underline"
            if (style.alignment?.horizontal) textAlign = style.alignment.horizontal
            if (style.alignment?.vertical) verticalAlign = style.alignment.vertical

            if (style.border) {
              const borderColorMap = (b: { style?: string; color?: { rgb?: string } } | undefined) => {
                if (!b || !b.style) return undefined
                const bColor = b.color?.rgb ? `#${b.color.rgb}` : "#000000"
                const borderStyleMap: Record<string, string> = {
                  thin: `1px solid ${bColor}`,
                  medium: `2px solid ${bColor}`,
                  thick: `3px solid ${bColor}`,
                  dotted: `1px dotted ${bColor}`,
                  dashed: `1px dashed ${bColor}`,
                  double: `3px double ${bColor}`,
                }
                return borderStyleMap[b.style] || `1px solid ${bColor}`
              }
              borderTop = borderColorMap(style.border.top)
              borderRight = borderColorMap(style.border.right)
              borderBottom = borderColorMap(style.border.bottom)
              borderLeft = borderColorMap(style.border.left)
            }
          }

          if (!borderTop && !borderRight && !borderBottom && !borderLeft) {
            const defaultBorder = "1px solid #d0d0d0"
            borderTop = defaultBorder
            borderRight = defaultBorder
            borderBottom = defaultBorder
            borderLeft = defaultBorder
          }
        }

        row.push({
          value,
          rowSpan: mergeInfo?.rowSpan ?? 1,
          colSpan: mergeInfo?.colSpan ?? 1,
          style: {
            backgroundColor,
            color,
            fontWeight,
            fontStyle,
            textDecoration,
            textAlign,
            verticalAlign,
            borderTop,
            borderRight,
            borderBottom,
            borderLeft,
          },
        })
      }
      cells.push(row)
    }

    sheetsData.push({
      name: sheetName,
      cells,
      colWidths,
    })
  }

  return sheetsData
}

export function ExcelPreview({ src }: Props) {
  const [sheets, setSheets] = useState<SheetData[]>([])
  const [activeSheetIndex, setActiveSheetIndex] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    async function load() {
      setLoading(true)
      setError(null)

      try {
        const response = await fetch(src, { credentials: "include" })
        if (!response.ok) throw new Error("无法预览此文件")
        const arrayBuffer = await response.arrayBuffer()

        const parsedSheets = parseExcelFile(arrayBuffer)
        if (!cancelled) {
          setSheets(parsedSheets)
          setActiveSheetIndex(0)
        }
      } catch (err) {
        console.error("[ExcelPreview] Failed to load:", err)
        if (!cancelled) setError("无法预览此文件")
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [src])

  const currentSheet = useMemo(() => sheets[activeSheetIndex], [sheets, activeSheetIndex])

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 size={20} className="animate-spin text-[hsl(var(--muted-foreground))]" />
      </div>
    )
  }

  if (error || sheets.length === 0) {
    return (
      <div className="flex h-full items-center justify-center px-4 text-sm text-[hsl(var(--muted-foreground))]">
        <p>无法预览此文件</p>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-[hsl(var(--background))]">
      {sheets.length > 1 && (
        <div className="flex gap-1 overflow-x-auto border-b border-[hsl(var(--border))] px-2 py-2">
          {sheets.map((sheet, index) => (
            <button
              type="button"
              key={sheet.name + index}
              onClick={() => setActiveSheetIndex(index)}
              className={
                index === activeSheetIndex
                  ? "rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--foreground))]"
                  : "rounded-md border border-transparent px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
              }
            >
              {sheet.name}
            </button>
          ))}
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto">
        <table className="min-w-full border-separate border-spacing-0 text-left">
          <colgroup>
            {currentSheet?.colWidths.map((width, i) => (
              <col key={i} style={{ width: `${width}px` }} />
            ))}
          </colgroup>
          <tbody>
            {currentSheet?.cells.map((row, rowIndex) => (
              <tr key={rowIndex}>
                {row.map((cell, colIndex) => {
                  if (cell.hidden) return null
                  return (
                    <td
                      key={colIndex}
                      rowSpan={cell.rowSpan > 1 ? cell.rowSpan : undefined}
                      colSpan={cell.colSpan > 1 ? cell.colSpan : undefined}
                      className="max-w-[320px] border-collapse"
                      style={{
                        padding: "4px 8px",
                        fontSize: "13px",
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        backgroundColor: cell.style.backgroundColor || "hsl(var(--background))",
                        color: cell.style.color || "hsl(var(--foreground))",
                        fontWeight: cell.style.fontWeight,
                        fontStyle: cell.style.fontStyle,
                        textDecoration: cell.style.textDecoration,
                        textAlign: cell.style.textAlign as "left" | "center" | "right" | undefined,
                        verticalAlign: cell.style.verticalAlign as "top" | "middle" | "bottom" | undefined,
                        borderTop: cell.style.borderTop || CELL_DEFAULT_BORDER,
                        borderRight: cell.style.borderRight || CELL_DEFAULT_BORDER,
                        borderBottom: cell.style.borderBottom || CELL_DEFAULT_BORDER,
                        borderLeft: cell.style.borderLeft || CELL_DEFAULT_BORDER,
                        minHeight: "24px",
                      }}
                    >
                      {cell.value}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
