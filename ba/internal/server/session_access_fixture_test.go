package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func TestExtraInfoSharedAccessFixture(t *testing.T) {
	raw, err := os.ReadFile("../runner/testdata/session_access.json")
	if err != nil {
		t.Fatal(err)
	}
	var matrix struct {
		Viewer string `json:"viewer"`
		Cases  []struct {
			Name     string  `json:"name"`
			Exists   bool    `json:"exists"`
			Owner    *string `json:"owner"`
			Shared   bool    `json:"shared"`
			Expected struct {
				Extra bool `json:"extra"`
				Write bool `json:"write"`
			} `json:"expected"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &matrix); err != nil {
		t.Fatal(err)
	}
	for _, tc := range matrix.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			db := extraInfoFixture(t)
			defer db.Close()
			if _, err := db.Exec(`UPDATE sessions SET user_id=?,shared=? WHERE id='s1'`, tc.Owner, tc.Shared); err != nil {
				t.Fatal(err)
			}
			if !tc.Exists {
				if _, err := db.Exec(`DELETE FROM sessions WHERE id='s1'`); err != nil {
					t.Fatal(err)
				}
			}
			handler := NewSessionExtraInfoHandler(db, "sqlite", extraAuthClient(t, matrix.Viewer))
			for _, request := range []struct {
				Method, Path string
				Allowed      bool
			}{
				{http.MethodGet, "/api/sessions/s1/extra_info", tc.Expected.Extra},
				{http.MethodPost, "/api/sessions/s1/upset_extra_info", tc.Expected.Write},
			} {
				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, httptest.NewRequest(request.Method, request.Path, strings.NewReader(`{"extra":{}}`)))
				want := http.StatusForbidden
				if !tc.Exists {
					want = http.StatusNotFound
				} else if request.Allowed {
					want = http.StatusOK
				}
				if rec.Code != want {
					t.Fatalf("%s: status=%d want=%d body=%s", request.Method, rec.Code, want, rec.Body.String())
				}
			}
		})
	}
}
