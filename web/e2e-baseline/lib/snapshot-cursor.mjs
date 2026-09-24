// 录制样本 REST 快照的帧游标。写成 .mjs 是为了能用 node --test 单独验证。
//
// 快照的 from_frames 表示「客户端收到这么多帧时，GET /turns 返回这份内容」。请求在途期间又到达的帧
// 会让「请求前」和「返回后」的帧数不同，这时说不清内容对应哪个游标，挂在哪一个都会让重放结果随 REST
// 延迟变化。所以请求前后各数一次，一致才采用；不一致就重试，重试用完仍不一致就丢弃并记下来。

/**
 * @template T
 * @param {{
 *   countFrames: () => number,        // 录制客户端当前已收到的帧数
 *   fetchSnapshot: () => Promise<T>,  // 拉一次 REST 快照
 *   maxAttempts?: number,
 * }} options
 * @returns {Promise<{ ok: true, fromFrames: number, response: T, attempts: number }
 *   | { ok: false, attempts: number, spans: Array<[number, number]> }>}
 */
export async function takeStableSnapshot({ countFrames, fetchSnapshot, maxAttempts = 3 }) {
  const spans = []
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const before = countFrames()
    const response = await fetchSnapshot()
    const after = countFrames()
    if (before === after) return { ok: true, fromFrames: after, response, attempts: attempt }
    spans.push([before, after])
  }
  return { ok: false, attempts: maxAttempts, spans }
}
