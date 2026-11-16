package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/personalmodels"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
)

const personalModelsPath = "/api/users/me/personal-models"

type personalModelHandlers struct {
	store *personalmodels.Store
	auth  *auth.Client
}

func (h *personalModelHandlers) fail(w http.ResponseWriter, err error) {
	if errors.Is(err, personalmodels.ErrUnavailable) {
		writeJSONError(w, 404, personalmodels.Unavailable)
	} else {
		writeJSONError(w, 503, "个人模型暂不可用，请稍后重试")
	}
}
func decodePersonalBody(w http.ResponseWriter, r *http.Request, v any) bool {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(v); err != nil {
		writeJSONError(w, 422, "请检查个人模型配置")
		return false
	}
	if decoder.Decode(new(any)) != io.EOF {
		writeJSONError(w, 422, "请检查个人模型配置")
		return false
	}
	return true
}
func validPersonalKey(key string) bool {
	if len(key) == 0 || len(key) > 4096 {
		return false
	}
	for _, r := range key {
		if r < 33 || r > 126 {
			return false
		}
	}
	return true
}
func validPersonalWindow(n int) bool { return n >= 1024 && n <= 10000000 }
func (h *personalModelHandlers) public() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth.ApplyCORS(w, r)
		w.Header().Set("Cache-Control", "no-store")
		user, credential, err := h.auth.UserIDWithCredential(r.Context(), r)
		if err != nil {
			auth.WriteAuthFailure(w, err)
			return
		}
		if user == "" {
			auth.WriteAuthFailure(w, auth.ErrUnauthorized)
			return
		}
		if credential.Token == "" {
			// The identity-only bridge does not return its selected credential.
			// Preserve the same restriction for explicit bearer PATs there.
			header := strings.TrimSpace(r.Header.Get("Authorization"))
			if len(header) > 7 && strings.EqualFold(header[:7], "Bearer ") {
				credential.Token = strings.TrimSpace(header[7:])
			}
		}
		// Web sessions and account JWTs may manage secrets; personal access tokens may only use them.
		if strings.HasPrefix(credential.Token, "sk-blade-") && !strings.HasPrefix(credential.Token, "sk-blade-v3-web-") {
			writeJSONError(w, 403, "请登录网页管理个人模型")
			return
		}
		id := r.PathValue("model_id")
		if id == "" {
			switch r.Method {
			case http.MethodGet:
				models, e := h.store.List(r.Context(), user)
				if e != nil {
					h.fail(w, e)
					return
				}
				writeUserJSON(w, 200, models)
			case http.MethodPost:
				var body struct {
					BaseURL       string `json:"base_url"`
					Model         string `json:"model"`
					APIKey        string `json:"api_key"`
					ContextWindow *int   `json:"context_window"`
				}
				if !decodePersonalBody(w, r, &body) {
					return
				}
				base, e := personalmodels.NormalizeURL(strings.TrimSpace(body.BaseURL))
				if e != nil {
					writeJSONError(w, 422, e.Error())
					return
				}
				model, key := strings.TrimSpace(body.Model), strings.TrimSpace(body.APIKey)
				window := 8192
				if body.ContextWindow != nil {
					window = *body.ContextWindow
				}
				printable := true
				for _, r := range model {
					if !unicode.IsPrint(r) {
						printable = false
					}
				}
				if model == "" || utf8.RuneCountInString(model) > 256 || !printable || !validPersonalKey(key) || !validPersonalWindow(window) {
					writeJSONError(w, 422, "请检查个人模型配置")
					return
				}
				m, e := h.store.Create(r.Context(), user, personalmodels.Model{BaseURL: base, Model: model, ContextWindow: window}, key)
				if e != nil {
					h.fail(w, e)
					return
				}
				writeUserJSON(w, 201, m)
			default:
				methodNotAllowed(w, r.Method)
			}
			return
		}
		if r.Method == http.MethodDelete {
			if err = h.store.Delete(r.Context(), user, id); err != nil {
				h.fail(w, err)
				return
			}
			w.WriteHeader(204)
			return
		}
		if r.Method != http.MethodPut {
			methodNotAllowed(w, r.Method)
			return
		}
		var key *string
		var window *int
		field := r.PathValue("field")
		if field == "" {
			field = strings.TrimPrefix(r.URL.Path, personalModelsPath+"/"+id+"/")
		}
		switch field {
		case "key":
			var body struct {
				APIKey string `json:"api_key"`
			}
			if !decodePersonalBody(w, r, &body) {
				return
			}
			value := strings.TrimSpace(body.APIKey)
			if !validPersonalKey(value) {
				writeJSONError(w, 422, "请输入有效的 API 密钥")
				return
			}
			key = &value
		case "context-window":
			var body struct {
				ContextWindow int `json:"context_window"`
			}
			if !decodePersonalBody(w, r, &body) {
				return
			}
			if !validPersonalWindow(body.ContextWindow) {
				writeJSONError(w, 422, "请检查上下文上限")
				return
			}
			window = &body.ContextWindow
		default:
			http.NotFound(w, r)
			return
		}
		m, e := h.store.Update(r.Context(), user, id, key, window)
		if e != nil {
			h.fail(w, e)
			return
		}
		writeUserJSON(w, 200, m)
	})
}

// Internal operations are registered only behind runnerServiceAuth. Metadata
// never reads a credential; resolve is for the runner's immutable provider snapshot.
func (h *personalModelHandlers) registerInternal(mux *http.ServeMux) {
	for _, operation := range []string{"metadata", "resolve"} {
		mux.HandleFunc("POST /api/internal/runner/personal-models/"+operation, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			var body struct {
				UserID  string `json:"user_id"`
				ModelID string `json:"model_id"`
			}
			if !decodePersonalBody(w, r, &body) {
				return
			}
			if operation == "metadata" {
				m, e := h.store.Get(r.Context(), body.UserID, body.ModelID)
				if e != nil {
					h.fail(w, e)
					return
				}
				writeUserJSON(w, 200, m)
				return
			}
			m, key, e := h.store.Resolve(r.Context(), body.UserID, body.ModelID)
			if e != nil {
				h.fail(w, e)
				return
			}
			writeUserJSON(w, 200, struct {
				personalmodels.Model
				APIKey string `json:"api_key"`
			}{m, key})
		})
	}
	mux.HandleFunc("POST /api/internal/runner/personal-models/{user_id}/{model_id}/chat/completions", h.complete)
}

// The service-authenticated caller supplies an owner identity, never a provider
// destination or API key. All external calls share the runner's pinned transport.
func (h *personalModelHandlers) complete(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	m, key, err := h.store.Resolve(r.Context(), r.PathValue("user_id"), r.PathValue("model_id"))
	if err != nil {
		h.fail(w, err)
		return
	}
	base, err := personalmodels.NormalizeURL(m.BaseURL)
	if err != nil {
		writeJSONError(w, 422, "个人模型服务地址无效")
		return
	}
	var body map[string]json.RawMessage
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<20))
	if err = decoder.Decode(&body); err != nil || body == nil {
		writeJSONError(w, 422, "请检查模型请求")
		return
	}
	body["model"], _ = json.Marshal(m.Model)
	payload, err := json.Marshal(body)
	if err != nil {
		writeJSONError(w, 422, "请检查模型请求")
		return
	}
	req, err := http.NewRequestWithContext(r.Context(), http.MethodPost, base+"/chat/completions", bytes.NewReader(payload))
	if err != nil {
		writeJSONError(w, 422, "个人模型服务地址无效")
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+key)
	client := *llm.PersonalModelHTTP()
	client.Timeout = 5 * time.Minute
	response, err := client.Do(req)
	if err != nil {
		writeJSONError(w, 502, "无法连接模型服务")
		return
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		writeJSONError(w, 502, "个人模型服务返回错误")
		return
	}
	w.Header().Set("Content-Type", response.Header.Get("Content-Type"))
	w.WriteHeader(response.StatusCode)
	// Flush each chunk so streaming background clients retain normal SSE semantics.
	buffer := make([]byte, 32<<10)
	for {
		n, e := response.Body.Read(buffer)
		if n > 0 {
			if _, err = w.Write(buffer[:n]); err != nil {
				return
			}
			_ = http.NewResponseController(w).Flush()
		}
		if e != nil {
			return
		}
	}
}
