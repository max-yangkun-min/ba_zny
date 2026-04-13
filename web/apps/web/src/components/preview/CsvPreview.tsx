import Papa from "papaparse"
import { useMemo } from "react"

interface CsvPreviewProps {
  content: string
  title?: string
}

interface ParsedCsvResult {
  rows: string[][]
  error: string | null
  warning: string | null
}

const FATAL_ERROR_TYPES = new Set(["Quotes", "Delimiter"])

function formatErrors(errors: Papa.ParseError[]): string {
  return errors
    .map((error) => {
      const rowLabel = typeof error.row === "number" ? `第 ${error.row + 1} 行` : "未知行"
      return `${rowLabel}：${error.message}`
    })
    .join("\n")
}

function normalizeCsvRow(row: unknown): string[] {
  if (!Array.isArray(row)) {
    return [row == null ? "" : String(row)]
  }
  return row.map((cell) => (cell == null ? "" : String(cell)))
}

function isEmptyRow(row: string[]): boolean {
  return row.every((cell) => cell.length === 0)
}

function padRow(row: string[], columnCount: number): string[] {
  if (row.length >= columnCount) return row
  return [...row, ...Array.from({ length: columnCount - row.length }, () => "")]
}

function parseCsvContent(content: string): ParsedCsvResult {
  try {
    const result = Papa.parse<string[]>(content, {
      skipEmptyLines: false,
    })

    const normalizedRows = result.data.map(normalizeCsvRow)
    while (normalizedRows.length > 0 && isEmptyRow(normalizedRows[normalizedRows.length - 1] ?? [])) {
      normalizedRows.pop()
    }

    if (normalizedRows.length === 0) {
      return {
        rows: [],
        error: formatErrors(result.errors) || "CSV 内容为空或未识别到有效数据",
        warning: null,
      }
    }

    const fatalErrors = result.errors.filter((error) => FATAL_ERROR_TYPES.has(error.type))
    const columnCount = normalizedRows.reduce((max, row) => Math.max(max, row.length), 0)
    return {
      rows: normalizedRows.map((row) => padRow(row, columnCount)),
      error: null,
      warning: fatalErrors.length > 0 ? formatErrors(fatalErrors) : null,
    }
  } catch (error) {
    return {
      rows: [],
      error: error instanceof Error ? error.message : "CSV 解析失败",
      warning: null,
    }
  }
}

function PreviewTitle({ title }: { title?: string }) {
  if (!title) return null
  return <div className="mb-2 text-xs font-mono text-[hsl(var(--muted-foreground))]">{title}</div>
}

export function CsvPreview({ content, title }: CsvPreviewProps) {
  const parsed = useMemo(() => parseCsvContent(content), [content])

  if (parsed.error) {
    return (
      <div className="flex h-full min-h-0 flex-col p-3">
        <PreviewTitle title={title} />
        <div className="mb-3 rounded border border-[hsl(var(--destructive))] bg-[hsl(var(--destructive))]/10 px-3 py-2 text-xs text-[hsl(var(--destructive))]">
          解析失败：{parsed.error}
        </div>
        <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap rounded bg-[hsl(var(--muted))] p-3 font-mono text-xs">
          {content}
        </pre>
      </div>
    )
  }

  const [headerRow, ...dataRows] = parsed.rows

  return (
    <div className="flex h-full min-h-0 flex-col p-3">
      <PreviewTitle title={title} />
      {parsed.warning && (
        <div className="mb-3 rounded border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-xs whitespace-pre-wrap text-amber-700 dark:text-amber-300">
          ⚠️ CSV 解析检测到错误（如未闭合引号或分隔符异常），表格内容可能错位，请核对原始数据：{"\n"}
          {parsed.warning}
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))]">
        <table className="min-w-full w-max border-separate border-spacing-0 text-sm">
          <thead>
            <tr>
              {headerRow.map((cell, index) => (
                <th
                  key={`header-${index}`}
                  className="sticky top-0 z-10 border-b border-r border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-left font-semibold whitespace-pre-wrap break-words text-[hsl(var(--foreground))]"
                >
                  {cell}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {dataRows.map((row, rowIndex) => (
              <tr
                key={`row-${rowIndex}`}
                className={rowIndex % 2 === 0 ? "bg-[hsl(var(--background))]" : "bg-[hsl(var(--muted))]"}
              >
                {row.map((cell, cellIndex) => (
                  <td
                    key={`cell-${rowIndex}-${cellIndex}`}
                    className="border-b border-r border-[hsl(var(--border))] px-3 py-2 align-top whitespace-pre-wrap break-words text-[hsl(var(--foreground))]"
                  >
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
