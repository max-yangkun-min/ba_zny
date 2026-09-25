import { Button } from "@blade-hq/ui/composites/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@blade-hq/ui/composites/tabs"
import type { ScheduledTaskData } from "@/agent"
import { useIsMobile } from "@/hooks/use-is-mobile"
import { CalendarDays, ListTodo, Plus } from "lucide-react"
import { useState } from "react"
import { CalendarView } from "./scheduled-tasks/CalendarView"
import { ScheduledTaskDialog } from "./scheduled-tasks/ScheduledTaskDialog"
import { TasksView } from "./scheduled-tasks/TasksView"

type ScheduledTab = "calendar" | "tasks"

function tabTriggerClass(active: boolean, isMobile: boolean) {
  return `flex items-center gap-2 rounded-md px-3 py-2 text-xs font-medium transition-colors ${
    isMobile ? "flex-1 justify-center" : ""
  } ${
    active
      ? "bg-accent text-foreground"
      : "text-muted-foreground hover:bg-[hsl(var(--accent))/0.6] hover:text-foreground"
  }`
}

const TAB_CONTENT_CLASS = "min-h-[calc(100vh-14rem)] flex-1 overflow-hidden"
// 手机宽度下月历是紧凑视图、高度随内容，不再撑满一屏，免得卡片底下空出一大块。
const MOBILE_TAB_CONTENT_CLASS = "min-w-0 overflow-hidden"

export function ScheduledTasksPage() {
  return (
    <main className="h-full min-w-0 overflow-y-auto bg-background text-foreground">
      <div className="mx-auto flex w-full max-w-7xl flex-col px-6 py-8">
        <ScheduledTasksContent />
      </div>
    </main>
  )
}

function ScheduledTasksContent() {
  const isMobile = useIsMobile()
  const [tab, setTab] = useState<ScheduledTab>("calendar")
  const [editingTask, setEditingTask] = useState<ScheduledTaskData | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const tabContentClass = isMobile ? MOBILE_TAB_CONTENT_CLASS : TAB_CONTENT_CLASS

  const openNewTask = () => {
    setEditingTask(null)
    setDialogOpen(true)
  }

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-border pb-4">
        <div>
          <h1 className="text-2xl font-semibold">定时任务</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            查看自动运行计划和即将触发的任务。
          </p>
        </div>
        <Button
          type="button"
          onClick={openNewTask}
          className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          <Plus size={16} />
          新建定时任务
        </Button>
      </div>

      {/* 手机宽度放不下左侧页签栏：页签横排到顶上，内容占满整行。 */}
      <Tabs
        orientation={isMobile ? "horizontal" : "vertical"}
        value={tab}
        onValueChange={(value) => setTab(value as ScheduledTab)}
        className={`mt-6 flex flex-1 overflow-hidden rounded-lg border border-border bg-card ${
          isMobile ? "flex-col" : ""
        }`}
      >
        <TabsList
          className={
            isMobile
              ? "flex shrink-0 gap-0.5 border-b border-border p-2"
              : "flex w-44 shrink-0 flex-col gap-0.5 border-r border-border p-2"
          }
        >
          <TabsTrigger value="calendar" className={tabTriggerClass(tab === "calendar", isMobile)}>
            <CalendarDays size={14} />
            日历
          </TabsTrigger>
          <TabsTrigger value="tasks" className={tabTriggerClass(tab === "tasks", isMobile)}>
            <ListTodo size={14} />
            任务列表
          </TabsTrigger>
        </TabsList>
        {/* 壳层已经提供了 <main> 滚动容器，这里再用 <main> 会让辅助技术看到两个
            main landmark（HTML-AAM 无条件映射 role=main），与其它壳内页面一致用 div。 */}
        <TabsContent value="calendar" className={tabContentClass}>
          <CalendarView onCreate={openNewTask} />
        </TabsContent>
        <TabsContent value="tasks" className={tabContentClass}>
          <TasksView
            onCreate={openNewTask}
            onEdit={(task) => {
              setEditingTask(task)
              setDialogOpen(true)
            }}
          />
        </TabsContent>
      </Tabs>
      {dialogOpen ? (
        <ScheduledTaskDialog
          key={editingTask?.id ?? "new"}
          task={editingTask}
          onClose={() => setDialogOpen(false)}
        />
      ) : null}
    </>
  )
}
