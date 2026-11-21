/** Status persisted by the board and projected in its change event. */
export type BoardTaskStatus = "todo" | "running" | "ended" | "archive"

/** One project in GET /api/agent-board/board-task-summary. */
export type ProjectTaskSummary = { project_id: number } & Record<BoardTaskStatus, number>
