package server

import (
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/memory"
)

func warmRunnerMemory() {
	started := time.Now()
	if err := memory.Warmup(); err != nil {
		log.Printf("memory tokenizer warmup failed: %v", err)
		return
	}
	log.Printf("memory tokenizer initialized in %s", time.Since(started))
}

func registerRunnerMemory(mux *http.ServeMux, store *memory.Store) {
	mux.HandleFunc("POST /api/internal/runner/memory-recall", func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			UserID   string  `json:"user_id"`
			Query    string  `json:"query"`
			Role     string  `json:"biz_role_owner"`
			MinScore float64 `json:"min_score"`
		}
		if !decodeRunnerRequest(w, r, &input) {
			return
		}
		if strings.TrimSpace(input.UserID) == "" || strings.TrimSpace(input.Query) == "" {
			writeJSONError(w, http.StatusBadRequest, "缺少用户或记忆检索内容")
			return
		}
		result, err := store.Recall(r.Context(), input.UserID, input.Query, input.Role, input.MinScore)
		if err != nil {
			writeJSONError(w, http.StatusServiceUnavailable, "暂时无法召回记忆")
			return
		}
		writeUserJSON(w, http.StatusOK, result)
	})
}
