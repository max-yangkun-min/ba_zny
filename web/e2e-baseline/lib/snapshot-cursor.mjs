
/**
 * @template T
 * @param {{
 *   countFrames: () => number,
 *   fetchSnapshot: () => Promise<T>,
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
