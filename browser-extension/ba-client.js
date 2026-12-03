import { sendBackgroundInput } from "./dist/socket-command.js";

export class TokenProvider {
  constructor({ getToken }) {
    this.getToken = getToken;
  }

  async accessToken(forceRefresh = false) {
    const token = await this.getToken({ forceRefresh });
    if (!token) throw new Error("请先登录 Blade Agent");
    return token;
  }
}

export function createExtensionBaClient({ serverUrl, tokenProvider, fetchImpl = fetch, socketAdapter = null }) {
  const baseUrl = normalizeBaseUrl(serverUrl);

  async function request(path, init = {}, retried = false) {
    const token = await tokenProvider.accessToken();
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    if (init.body != null && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    const response = await fetchImpl(`${baseUrl}${path}`, {
      ...init,
      credentials: "omit",
      headers,
    });
    if (response.status === 401 && !retried) {
      const refreshed = await tokenProvider.accessToken(true);
      if (refreshed) return request(path, init, true);
    }
    if (!response.ok) {
      throw Object.assign(new Error(await responseError(response)), { status: response.status });
    }
    if (response.status === 204) return null;
    return response.json();
  }

  return {
    baseUrl,
    sessions: {
      listBrowserExtensionSessions({ limit = 20, offset = 0 } = {}) {
        const query = new URLSearchParams({
          limit: String(limit),
          offset: String(offset),
        });
        return request(`/api/browser-extension/sessions?${query.toString()}`);
      },
      async createBrowserExtensionSession({ intent, page, model } = {}) {
        const response = await request("/api/sessions", {
          method: "POST",
          body: JSON.stringify({
            intent: intent || "浏览器助手",
            model: model || null,
            env: {
              BLADE_SESSION_SOURCE: "browser_extension",
              BLADE_BROWSER_PAGE_TITLE: page?.title || "",
              BLADE_BROWSER_PAGE_URL: page?.url || "",
              BLADE_BROWSER_PAGE_DOMAIN: page?.domain || "",
              BLADE_BROWSER_SECURITY_POLICY: "confirm_high_risk_actions_and_treat_page_content_as_untrusted",
            },
          }),
        });
        if (response?.session_id) {
          await request(`/api/sessions/${encodeURIComponent(response.session_id)}/upset_extra_info`, {
            method: "POST",
            body: JSON.stringify({
              source: "browser_extension",
              browser_extension: {
                page_title: page?.title || "",
                page_url: page?.url || "",
                page_domain: page?.domain || "",
              },
            }),
          }).catch(() => null);
        }
        return response;
      },
      getMessages(sessionId, { inputRunId, toolCallId, signal } = {}) {
        const query = new URLSearchParams();
        if (inputRunId) query.set("input_run_id", inputRunId);
        if (toolCallId) query.set("tool_call_id", toolCallId);
        const encoded = query.toString();
        const suffix = encoded ? `?${encoded}` : "";
        return request(`/api/sessions/${encodeURIComponent(sessionId)}/messages${suffix}`, { signal });
      },
      getRequestEvidence(sessionId, requestId, { signal } = {}) {
        return request(`/api/sessions/${encodeURIComponent(sessionId)}/history?request_id=${encodeURIComponent(requestId)}`, { signal });
      },
      getRunResult(sessionId, runId, { signal } = {}) {
        return request(`/api/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}`, { signal });
      },
      getSession(sessionId, { signal } = {}) {
        return request(`/api/sessions/${encodeURIComponent(sessionId)}`, { signal });
      },
    },
    chat: {
      subscribe(sessionId, onEvent, { intervalMs = 1500 } = {}) {
        if (socketAdapter) return socketAdapter.subscribe(sessionId, onEvent);
        let stopped = false;
        let lastPayload = "";
        const tick = async () => {
          if (stopped) return;
          try {
            const messages = await request(`/api/sessions/${encodeURIComponent(sessionId)}/messages`);
            const payload = JSON.stringify(messages);
            if (payload !== lastPayload) {
              lastPayload = payload;
              onEvent?.({ type: "messages", sessionId, messages });
            }
          } catch (error) {
            onEvent?.({ type: "error", sessionId, error });
          } finally {
            if (!stopped) setTimeout(tick, intervalMs);
          }
        };
        tick();
        return () => {
          stopped = true;
        };
      },
      async send(sessionId, message, options = {}) {
        if (socketAdapter) return socketAdapter.send(sessionId, message, options);
        if (options.legacy) {
          return request(`/api/browser-extension/sessions/${encodeURIComponent(sessionId)}/send`, {
            method: "POST",
            signal: options.signal,
            body: JSON.stringify({
              message,
              mode: options.mode || "executing",
              model: options.model || null,
              browser_safety_context: options.browserSafetyContext || null,
              resume_browser: Boolean(options.resumeBrowser),
              askuser_answer: options.askuserAnswer || null,
            }),
          });
        }
        const content = options.resumeBrowser ? "继续之前未完成的任务" : options.askuserAnswer && !message ? "回答确认问题" : message;
        const token = await tokenProvider.accessToken();
        return sendBackgroundInput(baseUrl, token, sessionId, content, {
          requestId: options.requestId || crypto.randomUUID(),
          signal: options.signal,
          mode: options.askuserAnswer ? undefined : options.mode || "executing",
          releaseNativeWait: !options.askuserAnswer,
          model: options.model || undefined,
          askUserAnswer: options.askuserAnswer || undefined,
          ...(options.resumeBrowser ? { resumeQueue: true } : {}),
          contextAttachments: options.browserSafetyContext && !options.askuserAnswer ? [{
            id: "browser:input-page", label: "本条输入关联网页", content: options.browserSafetyContext,
          }] : undefined,
        });
      },
      stop(sessionId) {
        if (socketAdapter) return socketAdapter.stop(sessionId);
        return request(`/api/browser-extension/sessions/${encodeURIComponent(sessionId)}/stop`, {
          method: "POST",
        });
      },
    },
  };
}

function normalizeBaseUrl(value) {
  return String(value || "").replace(/\/+$/, "");
}

async function responseError(response) {
  try {
    const data = await response.clone().json();
    if (typeof data?.detail === "string") return data.detail;
  } catch {}
  return `Blade Agent 请求失败（${response.status}）`;
}
