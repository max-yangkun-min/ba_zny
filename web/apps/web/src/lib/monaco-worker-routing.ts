type WorkerConstructor<T> = new () => T

export type MonacoWorkerConstructors<T> = {
  editor: WorkerConstructor<T>
  json: WorkerConstructor<T>
  css: WorkerConstructor<T>
  html: WorkerConstructor<T>
  typescript: WorkerConstructor<T>
}

export function createMonacoWorker<T>(label: string, workers: MonacoWorkerConstructors<T>): T {
  if (label === "json") return new workers.json()
  if (label === "css" || label === "scss" || label === "less") return new workers.css()
  if (label === "html" || label === "handlebars" || label === "razor") return new workers.html()
  if (label === "typescript" || label === "javascript") return new workers.typescript()
  return new workers.editor()
}
