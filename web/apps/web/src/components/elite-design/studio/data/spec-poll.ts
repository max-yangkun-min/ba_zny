// 专业设计工作台 spec 轮询的“快轮询 / 慢心跳”决策（纯函数，方便表驱动测试）。
//
// 轮询是为了在设计智能体还在写 spec.json 时把更新拉进来；一旦稳定就退避到低频
// 心跳，否则完成态会话会每 2.5s 全量重拉所有屏幕 HTML + JSON.stringify 比较，在
// 弱机上持续吃 CPU（issue #2151）。这里只退避、不彻底停：稳定会话仍以低频心跳
// 兜底，另一个 tab 更新或断线重连（历史回放、无流式边缘）时也能在一个心跳周期内
// 自愈拉到新 spec，天然满足“流式与历史结果一致”的不变量，无需额外的重新拉起信号。
//
// settled（可退避）要同时满足三条彼此独立的约束，容易顾此失彼，所以抽出来单测：
//   1. 内容真的变了才 setSpec —— 瞬时失败绝不覆盖“最近一次成功”的基线，否则失败
//      后再拿到同一版会被误判成变化、重建 spec 对象，把正在播放的演示打回第 0 步。
//   2. 退避必须建立在“流式结束后”的连续 N 次一致上 —— 流式期间（含跨越流式边界的
//      那一轮）不累计稳定确认，避免流式末尾一条陈旧样本立刻退避、停留在旧 spec 上。
//   3. 从没成功产出过 spec 的失败会话，用“连续 N 次拿不到”兜底，也能退避到心跳。

export interface SpecPollState {
  /** 最近一次“成功加载”的 spec JSON；只被成功加载更新。 */
  lastJson: string
  /** 是否成功加载过 spec（区分“瞬时失败”与“从没产出过 spec”）。 */
  hasLoaded: boolean
  /** 连续“非流式 + 与上次一致”的确认次数。 */
  stableCount: number
}

export interface SpecPollSample {
  /** 本轮加载到的 spec JSON；null 表示这次没拿到（瞬时失败或尚无 spec）。 */
  json: string | null
  /** 这一轮是否跨越了流式（发起时或返回时智能体仍在写）。 */
  spannedStreaming: boolean
}

export interface SpecPollStep {
  state: SpecPollState
  /** 是否应把本轮加载到的 spec 交给 setSpec 渲染。 */
  render: boolean
  /** 是否已稳定（可从快速轮询退避到低频心跳）。 */
  settled: boolean
}

export const INITIAL_SPEC_POLL_STATE: SpecPollState = {
  lastJson: "",
  hasLoaded: false,
  stableCount: 0,
}

export function nextSpecPollStep(
  prev: SpecPollState,
  sample: SpecPollSample,
  stableStop: number,
): SpecPollStep {
  const { json, spannedStreaming } = sample

  if (json !== null) {
    if (json !== prev.lastJson) {
      // 相对上一次成功加载真的变了：更新基线、渲染、稳定计数归零。
      return {
        state: { lastJson: json, hasLoaded: true, stableCount: 0 },
        render: true,
        settled: false,
      }
    }
    // 与上一次成功加载一致，落到下方稳定判定。
  } else if (prev.hasLoaded) {
    // 已成功过、这次只是瞬时失败：保留基线与显示的 spec，不计稳定、不停。
    return { state: { ...prev, stableCount: 0 }, render: false, settled: false }
  }

  // 内容与上次一致，或从没成功产出过 spec。流式期间不累计稳定确认。
  if (spannedStreaming) {
    return { state: { ...prev, stableCount: 0 }, render: false, settled: false }
  }
  const stableCount = prev.stableCount + 1
  return {
    state: { ...prev, stableCount },
    render: false,
    settled: stableCount >= stableStop,
  }
}
