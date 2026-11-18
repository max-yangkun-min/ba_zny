package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"strings"
	"time"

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
		// Only credential replacement remains here. Model configuration moved to
		// /api/users/me/model-config, which reuses the administrator handlers.
		id := r.PathValue("model_id")
		if id == "" || r.Method != http.MethodPut {
			methodNotAllowed(w, r.Method)
			return
		}
		field := r.PathValue("field")
		if field == "" {
			field = strings.TrimPrefix(r.URL.Path, personalModelsPath+"/"+id+"/")
		}
		switch field {
		case "key":
			var body struct {
				APIKey  string `json:"api_key"`
				BaseURL string `json:"base_url"`
				Model   string `json:"model"`
			}
			if !decodePersonalBody(w, r, &body) {
				return
			}
			value := strings.TrimSpace(body.APIKey)
			if !validPersonalKey(value) {
				writeJSONError(w, 422, "请输入有效的 API 密钥")
				return
			}
			// The record may not exist yet: configuration lives in the user's own
			// settings, and this table only holds the encrypted credential. The
			// service it belongs to is part of the authentication data.
			base, e := personalmodels.NormalizeURL(strings.TrimSpace(body.BaseURL))
			if e != nil {
				writeJSONError(w, 422, e.Error())
				return
			}
			m, e := h.store.UpsertKey(r.Context(), user, personalmodels.Model{
				ID: id, BaseURL: base, Model: strings.TrimSpace(body.Model), ContextWindow: 8192,
			}, value)
			if e != nil {
				h.fail(w, e)
				return
			}
			writeUserJSON(w, 200, m)
			return
		default:
			http.NotFound(w, r)
			return
		}
	})
}

// Internal operations are registered only behind runnerServiceAuth. Metadata
// never reads a credential; resolve is for the runner's immutable provider snapshot.
func (h *personalModelHandlers) registerInternal(mux *http.ServeMux) {
	for _, operation := range []string{"metadata", "resolve", "delete", "reseal", "upsert-key"} {
		mux.HandleFunc("POST /api/internal/runner/personal-models/"+operation, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			var body struct {
				UserID  string `json:"user_id"`
				ModelID string `json:"model_id"`
				BaseURL string `json:"base_url"`
				APIKey  string `json:"api_key"`
				Model   string `json:"model"`
			}
			if !decodePersonalBody(w, r, &body) {
				return
			}
			if operation == "upsert-key" {
				// A key submitted with the configuration has to reach the store that
				// actually sends requests; otherwise a rotation is silently ignored.
				// An existing record keeps its address, so the ciphertext stays bound
				// to the destination the configuration was saved with.
				e := h.store.RotateKey(r.Context(), body.UserID, body.ModelID, body.APIKey)
				if errors.Is(e, personalmodels.ErrUnavailable) {
					base, nerr := personalmodels.NormalizeURL(body.BaseURL)
					if nerr != nil {
						writeJSONError(w, 422, nerr.Error())
						return
					}
					_, e = h.store.UpsertKey(r.Context(), body.UserID, personalmodels.Model{
						ID: body.ModelID, BaseURL: base, Model: body.Model, ContextWindow: 8192,
					}, body.APIKey)
				}
				if e != nil {
					h.fail(w, e)
					return
				}
				w.WriteHeader(204)
				return
			}
			if operation == "reseal" {
				// The service address is authentication data, so a provider whose
				// address changed keeps its old ciphertext until it is sealed again.
				// Skipping this left requests going to the previous destination.
				if e := h.store.ChangeDestination(r.Context(), body.UserID, body.ModelID, body.BaseURL); e != nil && !errors.Is(e, personalmodels.ErrUnavailable) {
					h.fail(w, e)
					return
				}
				w.WriteHeader(204)
				return
			}
			if operation == "delete" {
				// Only the credential is removed here: model configuration lives
				// in the user's own settings record.
				if e := h.store.Delete(r.Context(), body.UserID, body.ModelID); e != nil && !errors.Is(e, personalmodels.ErrUnavailable) {
					h.fail(w, e)
					return
				}
				w.WriteHeader(204)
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
	mux.HandleFunc("POST /api/internal/runner/personal-models/check-url", func(w http.ResponseWriter, r *http.Request) {
		// The same policy that guards a stored credential has to guard the draft
		// addresses the setup form probes, or that form becomes a way to reach
		// services the user's own model could never talk to.
		w.Header().Set("Cache-Control", "no-store")
		var body struct {
			BaseURL string `json:"base_url"`
		}
		if !decodePersonalBody(w, r, &body) {
			return
		}
		if _, e := personalmodels.NormalizeURL(body.BaseURL); e != nil {
			writeJSONError(w, 422, e.Error())
			return
		}
		w.WriteHeader(204)
	})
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
	// The caller names the model it selected. One credential covers every model
	// on a provider, so the stored name is only the first one and rewriting the
	// body with it sent requests for other models to the wrong destination model.
	if _, ok := body["model"]; !ok {
		body["model"], _ = json.Marshal(m.Model)
	}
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
		// The transport refuses non-public addresses. A local proxy that resolves
		// the service to a reserved range lands here, and "cannot connect" alone
		// sent people looking for a wrong key. Say what actually failed.
		log.Printf("personal model connect failed: host=%s err=%v", req.URL.Host, err)
		writeJSONError(w, 502, "无法连接模型服务："+err.Error())
		return
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		log.Printf("personal model returned %d: host=%s", response.StatusCode, req.URL.Host)
		writeJSONError(w, 502, "个人模型服务返回错误："+response.Status)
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
