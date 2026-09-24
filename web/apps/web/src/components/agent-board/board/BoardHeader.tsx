import { Checkbox } from "@blade-hq/ui/components/checkbox"
import { ToggleGroup, ToggleGroupItem } from "@blade-hq/ui/composites/toggle-group"
import { Popover, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import { Kanban, List, SlidersHorizontal } from "lucide-react"
import { useId } from "react"
import type { BoardTaskStatus } from "../api/types"
import {
  BOARD_COLUMNS,
  getProgressStatusPillStyle,
  PROGRESS_COLUMNS,
  PROGRESS_STATUS_PILL_CLASS,
} from "./board-model"
import { StatusFlowIcon } from "./board-ui"

const VIEW_TOGGLE_ITEM_CLASS =
  "inline-flex h-7 items-center gap-1.5 rounded-[8px] px-3 text-xs font-medium text-muted-foreground hover:text-foreground data-[state=on]:bg-card data-[state=on]:text-foreground"

/** 全屏看板的头部条：看板/列表切换、任务数、「我的待办」开关与状态筛选。 */
export function BoardHeader({
  hideViewToggle,
  fullView,
  onFullViewChange,
  filteredCount,
  totalCount,
  myTasksOnly,
  onToggleMyTasks,
  myPendingCount,
  visibleStatuses,
  onVisibleStatusesChange,
}: {
  hideViewToggle: boolean
  fullView: "board" | "list"
  onFullViewChange: (view: "board" | "list") => void
  filteredCount: number
  totalCount: number
  myTasksOnly: boolean
  onToggleMyTasks: () => void
  myPendingCount: number
  visibleStatuses: Set<BoardTaskStatus>
  onVisibleStatusesChange: (updater: (current: Set<BoardTaskStatus>) => Set<BoardTaskStatus>) => void
}) {
  const filterIdPrefix = useId()
  const activeFilterCount = BOARD_COLUMNS.filter((column) =>
    column.statuses.some((status) => visibleStatuses.has(status)),
  ).length

  return (
    <div className="flex h-12 shrink-0 items-center gap-3 border-b border-border px-4">
      {hideViewToggle ? null : (
        <ToggleGroup
          type="single"
          value={fullView}
          // 单选组再点一次当前项会传空值：视图不能被取消，忽略它
          onValueChange={(value) => {
            if (value === "board" || value === "list") onFullViewChange(value)
          }}
          className="inline-flex rounded-[8px] bg-muted p-0.5"
        >
          <ToggleGroupItem value="board" className={VIEW_TOGGLE_ITEM_CLASS}>
            <Kanban size={14} />
            看板
          </ToggleGroupItem>
          <ToggleGroupItem value="list" className={VIEW_TOGGLE_ITEM_CLASS}>
            <List size={14} />
            列表
          </ToggleGroupItem>
        </ToggleGroup>
      )}
      <span className="text-xs text-muted-foreground">
        {filteredCount} / {totalCount} 个任务
      </span>
      <div className="flex-1" />
      <button
        type="button"
        onClick={onToggleMyTasks}
        className={`inline-flex h-8 items-center gap-1.5 rounded-[8px] border px-3 text-xs transition-colors ${
          myTasksOnly
            ? "border-border bg-muted text-foreground"
            : "border-border text-muted-foreground hover:bg-muted hover:text-foreground"
        }`}
        aria-pressed={myTasksOnly}
        title="只看指派给我的任务"
      >
        我的待办
        {myPendingCount > 0 ? (
          <span className="rounded bg-primary px-1.5 py-0.5 text-[10px] font-medium text-primary-foreground">
            {myPendingCount}
          </span>
        ) : null}
      </button>
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-border px-3 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            title="筛选"
          >
            <SlidersHorizontal size={14} />
            筛选
            {activeFilterCount < BOARD_COLUMNS.length ? (
              <span className="rounded bg-muted px-1.5 py-0.5 text-[10px]">
                {activeFilterCount}
              </span>
            ) : null}
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-52 p-2">
          <div className="px-2 pb-2 pt-1 text-xs font-medium text-foreground">显示状态</div>
          <div className="grid gap-1">
            {BOARD_COLUMNS.map((column) => {
              const checked = column.statuses.every((status) => visibleStatuses.has(status))
              return (
              <label
                key={column.key}
                htmlFor={`${filterIdPrefix}-${column.key}`}
                className="flex cursor-pointer items-center gap-2 rounded-[8px] px-2 py-1.5 text-xs hover:bg-muted"
              >
                <Checkbox
                  id={`${filterIdPrefix}-${column.key}`}
                  checked={checked}
                  onCheckedChange={(next) => {
                    const nextChecked = next === true
                    onVisibleStatusesChange((current) => {
                      const updated = new Set(current)
                      for (const status of column.statuses) {
                        if (nextChecked) {
                          updated.add(status)
                        } else {
                          updated.delete(status)
                        }
                      }
                      return updated
                    })
                  }}
                />
                <span
                  className={`inline-flex items-center gap-1.5 rounded-[8px] px-2 py-1 ${PROGRESS_STATUS_PILL_CLASS[column.key]}`}
                  style={getProgressStatusPillStyle(column.key)}
                >
                  <StatusFlowIcon status={column.key} size={12} />
                  {column.title}
                </span>
              </label>
              )
            })}
          </div>
          <div className="mt-2 flex items-center justify-between border-t border-border px-2 pt-2">
            <button
              type="button"
              className="text-xs text-muted-foreground hover:text-foreground"
              onClick={() => onVisibleStatusesChange(() => new Set())}
            >
              清空
            </button>
            <button
              type="button"
              className="text-xs font-medium text-primary"
              onClick={() => onVisibleStatusesChange(() => new Set(PROGRESS_COLUMNS.map((column) => column.key)))}
            >
              全部
            </button>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  )
}
