export type CommandHandler = (payload: unknown, meta: { toolCallId?: string }) => void

interface BufferedCommand {
  payload: unknown
  meta: { toolCallId?: string }
}

/** 每个 action 在 handler 注册前最多缓冲的指令条数，超出丢最旧的。 */
const BUFFER_LIMIT_PER_ACTION = 20

/**
 * 指令注册表：onCommand 事后注册 + 注册前缓冲补投。
 *
 * action 的来源见 ./protocol.ts 顶部说明——它由技能作者在工具返回值的
 * `_meta.bridge` 字段里写入，是技能作者与宿主页面开发者的业务契约。
 * 缓冲的意义：指令可能在页面还没来得及调用 onCommand 时就到达（比如
 * 历史回放），先存起来、注册时立刻补投，消除"注册晚了漏事件"的坑。
 */
export class CommandRegistry {
  private handlers = new Map<string, Set<CommandHandler>>()
  private buffered = new Map<string, BufferedCommand[]>()

  onCommand(action: string, handler: CommandHandler): () => void {
    let set = this.handlers.get(action)
    if (!set) {
      set = new Set()
      this.handlers.set(action, set)
    }
    set.add(handler)

    const pending = this.buffered.get(action)
    if (pending?.length) {
      this.buffered.delete(action)
      for (const command of pending) {
        this.invoke(handler, action, command)
      }
    }
    return () => {
      this.handlers.get(action)?.delete(handler)
    }
  }

  dispatch(action: string, payload: unknown, meta: { toolCallId?: string } = {}): void {
    const set = this.handlers.get(action)
    if (set && set.size > 0) {
      for (const handler of [...set]) {
        this.invoke(handler, action, { payload, meta })
      }
      return
    }
    let pending = this.buffered.get(action)
    if (!pending) {
      pending = []
      this.buffered.set(action, pending)
    }
    pending.push({ payload, meta })
    if (pending.length > BUFFER_LIMIT_PER_ACTION) {
      pending.shift()
      console.warn(
        `[agent-client] 指令 "${action}" 无人处理且缓冲已满，最旧的一条已丢弃。` +
          `请调用 onCommand("${action}", handler) 注册处理函数。`,
      )
    }
  }

  private invoke(handler: CommandHandler, action: string, command: BufferedCommand): void {
    try {
      handler(command.payload, command.meta)
    } catch (error) {
      console.warn(`[agent-client] 指令 "${action}" 的处理函数抛出异常：`, error)
    }
  }

  clear(): void {
    this.handlers.clear()
    this.buffered.clear()
  }
}
