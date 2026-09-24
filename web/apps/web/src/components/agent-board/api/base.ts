/**
 * 软件工厂接口的唯一前缀。调 blade-agent 后端一律经 `apiFetchResponse`（BladeClient 带 token），
 * 不要用原生 fetch。
 */
export const AGENT_BOARD_API = "/api/agent-board"
