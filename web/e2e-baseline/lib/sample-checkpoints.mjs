// 录制样本的检查点完整性。纯函数，单元测试见 unit/sample-checkpoints.test.mjs。

/**
 * 录制样本必须同时带回放与断线两个检查点：缺了的话一致性夹具会按「路径不适用」直接跳过，
 * 等于这份真实样本没有覆盖回放 / 重连。返回缺失说明，完整时返回 null。
 * @param {{ replay_join_at?: number, reconnect_gap?: [number, number] }} paths choosePaths 的结果
 */
export function missingCheckpoints(paths) {
  const missing = []
  if (paths.replay_join_at === undefined) missing.push("回放检查点 replay_join_at（运行中没有可用的 REST 快照）")
  if (paths.reconnect_gap === undefined) missing.push("断线检查点 reconnect_gap（最后一轮帧数不足或没有可恢复的快照）")
  return missing.length ? `缺少${missing.join("、")}` : null
}

/** S4 这份真实样本必须覆盖的事件类别：计划更新、工具成功、未作答的提问（样本名 s4-plan-tool-ask 即由此而来）。 */
export const REQUIRED_S4_CATEGORIES = ["plan_update", "tool_success", "ask_unanswered"]

/**
 * 模型输出不确定：某次运行可能跳过计划、工具或提问。缺了必需类别的录制不能覆盖已有样本，
 * 否则真实协议覆盖会悄悄变弱（手写样本仍能让「类别全覆盖」断言通过，发现不了）。
 * @param {string[]} categories detectCategories 的结果
 */
export function missingCategories(categories) {
  const missing = REQUIRED_S4_CATEGORIES.filter((category) => !categories.includes(category))
  return missing.length ? `缺少必需的事件类别 ${missing.join("、")}（模型这次没有走完计划、工具、提问三步）` : null
}
