// agent-client 的 schemas/task 是唯一来源（#2726）：本文件只做转出，
// 保留 `@/agent/schemas/task` 这个导入路径给消费者用，不再有第二份定义。
export { Task, TaskStatus } from "@blade-hq/agent-client/internal"
