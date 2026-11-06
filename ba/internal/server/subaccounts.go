package server

import (
	"context"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
)

const subaccountsPath = "/api/auth/subaccounts"
const subaccountCredentialPath = subaccountsPath + "/{account_id}/credential"

// OAuth owns account relationships and credentials. This cold management path
// forwards only the caller's verified credential, never a service/admin token.
func subaccountsHandler(client *auth.Client, endpoint string) http.Handler {
	upstream := &http.Client{Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth.ApplyCORS(w, r)
		_, credential, err := client.UserIDWithCredential(r.Context(), r)
		if err != nil {
			auth.WriteAuthFailure(w, err)
			return
		}
		if endpoint == "" || credential.Token == "" {
			writeJSONError(w, 503, "账号服务尚未就绪")
			return
		}
		path := "/api/v1/subaccounts"
		if id := r.PathValue("account_id"); id != "" {
			if strings.ContainsAny(id, "/\\") || len(id) > 128 {
				writeJSONError(w, 400, "账号标识无效")
				return
			}
			path += "/" + url.PathEscape(id) + "/credential"
		}
		ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
		defer cancel()
		request, err := http.NewRequestWithContext(ctx, r.Method, strings.TrimRight(endpoint, "/")+path, http.MaxBytesReader(w, r.Body, 4096))
		if err != nil {
			writeJSONError(w, 502, "账号服务请求失败")
			return
		}
		request.Header.Set("Authorization", "Bearer "+credential.Token)
		request.Header.Set("Content-Type", "application/json")
		response, err := upstream.Do(request)
		if err != nil {
			writeJSONError(w, 502, "账号服务暂不可用")
			return
		}
		defer response.Body.Close()
		body, err := io.ReadAll(io.LimitReader(response.Body, 1<<20+1))
		if err != nil || len(body) > 1<<20 {
			writeJSONError(w, 502, "账号服务响应无效")
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		// An OAuth deployment without these endpoints may return its SPA with 200.
		// Do not relabel that page as a successful account API response.
		if !json.Valid(body) {
			log.Printf("subaccounts: invalid OAuth JSON response (status=%d)", response.StatusCode)
			writeJSONError(w, http.StatusBadGateway, "子账号服务暂不可用，请联系管理员确认账号服务已就绪")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(response.StatusCode)
		_, _ = w.Write(body)
	})
}
