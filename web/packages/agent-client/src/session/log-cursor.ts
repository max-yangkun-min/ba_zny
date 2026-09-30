import type { RawEvent } from "../shared/projection"

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

/** Shared by full and status subscriptions. UI sequence and run_id are unrelated. */
export class LogCursor {
  private sequence = 0
  private epoch = 0
  private readonly deltas = new Map<number, number>()

  subscription(): { after_log_seq?: number } {
    return this.sequence > 0 ? { after_log_seq: this.sequence } : {}
  }

  consume(events: RawEvent[]): { events: RawEvent[]; reload: boolean } {
    const accepted: RawEvent[] = []
    let reload = false
    for (const event of events) {
      if (event.type === "log:retract") {
        this.deltas.clear()
        reload = true
        continue
      }
      if (event.type === "log:record") {
        if (!positive(event.log_seq) || event.log_seq <= this.sequence) continue
        const nested = event.payload.events
        if (!Array.isArray(nested)) continue
        // The server sends one envelope per record, including records with no
        // visible event. Several derived events can share the same log_seq.
        if (positive(event.payload.epoch) && event.payload.epoch !== this.epoch) {
          this.epoch = event.payload.epoch
          this.deltas.clear()
          reload = true
        }
        accepted.push(...nested as RawEvent[])
        if (["step_end", "run_end", "truncate"].includes(String(event.payload.kind))) {
          for (const step of this.deltas.keys()) if (step <= event.log_seq) this.deltas.delete(step)
        }
        this.sequence = event.log_seq
        continue
      }
      if (event.type === "llm:stream:reset" && positive(event.step_log_seq)) {
        this.deltas.delete(event.step_log_seq)
      }
      if (positive(event.step_log_seq) && positive(event.delta_seq)) {
        if (event.delta_seq <= (this.deltas.get(event.step_log_seq) ?? 0)) continue
        this.deltas.set(event.step_log_seq, event.delta_seq)
      }
      if (event.type === "log:delta" && Array.isArray(event.payload.events)) {
        accepted.push(...event.payload.events as RawEvent[])
      } else {
        accepted.push(event)
      }
    }
    return { events: accepted, reload }
  }
}
