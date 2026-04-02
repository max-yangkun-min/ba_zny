import type { DatabaseResource } from "@agent/core"

type DatabaseStatus = "healthy" | "warning" | "offline"

type MockDatabase = DatabaseResource & {
  status: DatabaseStatus
  host: string
  port: string | number
  tables: string[]
}

const MOCK_DATABASES: MockDatabase[] = [
  {
    id: "db-mysql-order",
    name: "MySQL订单中心",
    description: "订单中心主库，存储订单和支付流水",
    tags: ["mysql", "生产", "订单中心"],
    type: "data",
    subtype: "db",
    driver: "mysql",
    host: "192.168.1.100",
    port: 3306,
    tables: ["orders", "order_items", "payments"],
    config: {
      user: "order_admin",
      password: "********",
      database: "order_center",
      charset: "utf8mb4",
      ssl: true,
    },
    status: "healthy",
  },
  {
    id: "db-postgresql-analytics",
    name: "PostgreSQL用户行为分析库",
    description: "用户行为分析仓库，用于用户画像与留存分析",
    tags: ["postgresql", "分析", "数据仓库"],
    type: "data",
    subtype: "db",
    driver: "postgresql",
    host: "10.2.2.55",
    port: 5432,
    tables: ["events", "sessions", "journeys"],
    config: {
      user: "analytics",
      password: "********",
      database: "user_behavior_analytics",
      schema: "analytics",
      ssl_mode: "require",
    },
    status: "warning",
  },
]

function statusBadge(status: DatabaseStatus) {
  if (status === "healthy") {
    return {
      label: "健康",
      dot: "bg-emerald-400",
      wrapper: "border-emerald-400/35 bg-emerald-500/15 text-emerald-200",
    }
  }

  if (status === "warning") {
    return {
      label: "告警",
      dot: "bg-amber-400",
      wrapper: "border-amber-400/30 bg-amber-500/15 text-amber-200",
    }
  }

  return {
    label: "草稿",
    dot: "bg-white/50",
    wrapper: "border-white/25 bg-white/10 text-white/75",
  }
}

function driverTag(driver: string) {
  const label = driver.toLowerCase() === "postgresql" ? "PostgreSQL" : "MySQL"

  return {
    label,
    wrapper:
      "border-[hsl(var(--studio-primary))]/35 bg-[hsl(var(--studio-accent))] text-[hsl(var(--studio-primary))]",
  }
}

export function DatabasesPage() {
  return (
    <div className="min-h-[calc(100vh-3.5rem)] bg-[hsl(var(--background))] p-6 text-[hsl(var(--foreground))]">
      <div className="rounded-xl border border-white/10 bg-[hsl(var(--card))] p-4">
        <header className="mb-4 flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-white">数据库管理</h2>
          <button
            type="button"
            className="h-9 rounded-md bg-[hsl(var(--studio-primary))] px-3 text-sm font-medium text-[hsl(var(--studio-primary-fg))] transition-colors hover:bg-[hsl(265_70%_50%)]"
          >
            + 新建连接
          </button>
        </header>

        <div className="grid gap-4 md:grid-cols-3">
          {MOCK_DATABASES.map((database) => {
            const status = statusBadge(database.status)
            const driver = driverTag(database.driver)

            return (
              <article
                key={database.id}
                className="flex min-h-[200px] flex-col rounded-lg border border-white/12 bg-[hsl(var(--background))] p-4"
              >
                <div className="mb-3 flex items-start justify-between gap-2">
                  <div className="space-y-1">
                    <h3 className="text-sm font-semibold text-white">{database.name}</h3>
                    <p className="text-xs text-white/65">{database.host}:{database.port}</p>
                  </div>
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs ${status.wrapper}`}
                  >
                    <span className={`size-2 rounded-full ${status.dot}`} />
                    {status.label}
                  </span>
                </div>

                <span
                  className={`mb-2 inline-flex items-center rounded-full border px-2.5 py-1 text-[11px] ${driver.wrapper}`}
                >
                  {driver.label}
                </span>

                <p className="mb-3 text-xs text-white/65">{database.description}</p>

                <div className="mb-3 text-xs text-white/70">表列表</div>
                <div className="mb-4 flex flex-wrap gap-1.5">
                  {database.tables.length === 0 ? (
                    <span className="text-xs text-white/55">暂无表结构信息</span>
                  ) : (
                    database.tables.map((table) => (
                      <span
                        key={table}
                        className="rounded-full border border-white/20 px-2 py-0.5 text-[11px] text-white/80"
                      >
                        {table}
                      </span>
                    ))
                  )}
                </div>

                <button
                  type="button"
                  className="mt-auto inline-flex w-fit rounded-md border border-white/20 px-3 py-1.5 text-xs transition-colors hover:border-white/40 hover:bg-white/5"
                >
                  编辑
                </button>
              </article>
            )
          })}
        </div>
      </div>
    </div>
  )
}
