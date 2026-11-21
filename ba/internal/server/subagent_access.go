package server

import (
	"net/http"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func subagentWriteGuard(reader *sessions.Reader, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodOptions {
			if id, ok := sessionIDForRouting(r.URL.Path); ok {
				readonly, err := reader.SubagentReadonly(r.Context(), id)
				if err != nil {
					http.Error(w, "Session lookup failed", http.StatusInternalServerError)
					return
				}
				if readonly {
					http.Error(w, "This session is read-only", http.StatusForbidden)
					return
				}
			}
		}
		next.ServeHTTP(w, r)
	})
}
