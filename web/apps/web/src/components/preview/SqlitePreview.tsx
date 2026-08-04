import { apiFetch } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import { Database, Table2 } from "lucide-react"
import { useState } from "react"

const PAGE_SIZE = 50

type SqliteTable = {
  name: string
  type: string
  row_count: number | null
}

type SqlitePayload = {
  tables: SqliteTable[]
  table?: string
  create_sql?: string
  columns?: string[]
  rows?: (string | number | null)[][]
  total?: number
  offset?: number
}

function buildUrl(apiPath: string, table: string | null, page: number): string {
  if (!table) return apiPath
  const params = new URLSearchParams({
    table,
    offset: String(page * PAGE_SIZE),
    limit: String(PAGE_SIZE),
  })
  return `${apiPath}?${params.toString()}`
}

function formatCell(value: string | number | null): string {
  if (value === null) return "NULL"
  return String(value)
}

/**
 * SQLite 数据库预览：左边列表、右边表数据。
 *
 * 快速搭建默认用 PocketBase，业务数据都落在 `pb_data/data.db` 里——做完应用想确认
 * 数据真的写进去了，在这里直接看，不用让智能体跑命令行。只读。
 */
export function SqlitePreview({
  apiPath,
  downloadUrl,
  title,
}: { apiPath: string; downloadUrl?: string; title?: string }) {
  const [activeTable, setActiveTable] = useState<string | null>(null)
  const [page, setPage] = useState(0)
  const [showSchema, setShowSchema] = useState(false)

  const { data, error, isLoading } = useQuery({
    queryKey: ["sqlite-preview", apiPath, activeTable, page],
    queryFn: () => apiFetch<SqlitePayload>(buildUrl(apiPath, activeTable, page)),
    staleTime: 10_000,
  })

  if (isLoading && !data) {
    return <Centered>读取数据库中...</Centered>
  }
  if (error) {
    // 桌面工作区读不到本地文件路径（后端 409），别的读取失败也一样——总得让用户
    // 能把文件拿走，不能只留一句错误。
    return (
      <Centered>
        <span>{error instanceof Error ? error.message : "数据库读取失败"}</span>
        {downloadUrl ? (
          <a
            href={downloadUrl}
            download={title}
            className="mt-2 block underline underline-offset-2 hover:text-[hsl(var(--foreground))]"
          >
            下载这个文件
          </a>
        ) : null}
      </Centered>
    )
  }

  const tables = data?.tables ?? []
  if (tables.length === 0) {
    return <Centered>这个数据库里还没有任何表</Centered>
  }

  const total = data?.total ?? 0
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-[hsl(var(--border))] px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">
        <Database size={13} aria-hidden="true" />
        <span className="truncate">{title ?? "数据库"}</span>
        <span>· {tables.length} 张表</span>
      </div>
      <div className="flex min-h-0 flex-1">
        <div className="w-44 shrink-0 overflow-y-auto border-r border-[hsl(var(--border))] p-2">
          {tables.map((item) => (
            <button
              key={item.name}
              type="button"
              onClick={() => {
                setActiveTable(item.name)
                setPage(0)
                setShowSchema(false)
              }}
              className={`flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-xs transition-colors ${
                activeTable === item.name
                  ? "bg-[hsl(var(--muted))] text-[hsl(var(--foreground))]"
                  : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
              }`}
            >
              <Table2 size={12} className="shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">{item.name}</span>
              {item.row_count === null ? null : (
                <span className="shrink-0 tabular-nums">{item.row_count}</span>
              )}
            </button>
          ))}
        </div>

        <div className="flex min-w-0 flex-1 flex-col">
          {!activeTable ? (
            <Centered>选择左边的表查看数据</Centered>
          ) : (
            <>
              <div className="flex shrink-0 items-center gap-3 border-b border-[hsl(var(--border))] px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))]">
                <span className="truncate font-medium text-[hsl(var(--foreground))]">
                  {activeTable}
                </span>
                <span>共 {total} 行</span>
                {data?.create_sql ? (
                  <button
                    type="button"
                    onClick={() => setShowSchema((value) => !value)}
                    className="ml-auto rounded-md px-2 py-0.5 hover:bg-[hsl(var(--accent))]"
                  >
                    {showSchema ? "看数据" : "看表结构"}
                  </button>
                ) : null}
              </div>

              {showSchema ? (
                <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap p-3 font-mono text-xs leading-5">
                  {data?.create_sql}
                </pre>
              ) : (
                <div className="min-h-0 flex-1 overflow-auto">
                  <table className="w-full border-collapse text-xs">
                    <thead className="sticky top-0 bg-[hsl(var(--card))]">
                      <tr>
                        {(data?.columns ?? []).map((column) => (
                          <th
                            key={column}
                            className="whitespace-nowrap border-b border-[hsl(var(--border))] px-2 py-1.5 text-left font-medium text-[hsl(var(--muted-foreground))]"
                          >
                            {column}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {(data?.rows ?? []).map((row, rowIndex) => (
                        // 任意表结构没有可用主键，页码 + 行号就是这一页里的稳定身份
                        <tr key={`${page}-${rowIndex}`} className="hover:bg-[hsl(var(--muted))]/40">
                          {row.map((cell, cellIndex) => (
                            <td
                              key={`${data?.columns?.[cellIndex] ?? cellIndex}`}
                              className="max-w-[24rem] truncate border-b border-[hsl(var(--border))]/60 px-2 py-1 align-top font-mono"
                              title={formatCell(cell)}
                            >
                              {cell === null ? (
                                <span className="text-[hsl(var(--muted-foreground))]">NULL</span>
                              ) : (
                                formatCell(cell)
                              )}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {(data?.rows ?? []).length === 0 ? <Centered>这张表还没有数据</Centered> : null}
                </div>
              )}

              {!showSchema && totalPages > 1 ? (
                <div className="flex shrink-0 items-center justify-center gap-3 border-t border-[hsl(var(--border))] px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))]">
                  <button
                    type="button"
                    disabled={page === 0}
                    onClick={() => setPage((value) => Math.max(0, value - 1))}
                    className="rounded-md px-2 py-0.5 hover:bg-[hsl(var(--accent))] disabled:opacity-40"
                  >
                    上一页
                  </button>
                  <span className="tabular-nums">
                    {page + 1} / {totalPages}
                  </span>
                  <button
                    type="button"
                    disabled={page + 1 >= totalPages}
                    onClick={() => setPage((value) => value + 1)}
                    className="rounded-md px-2 py-0.5 hover:bg-[hsl(var(--accent))] disabled:opacity-40"
                  >
                    下一页
                  </button>
                </div>
              ) : null}
            </>
          )}
        </div>
      </div>
    </div>
  )
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-full items-center justify-center px-6 text-center text-sm text-[hsl(var(--muted-foreground))]">
      <p>{children}</p>
    </div>
  )
}
