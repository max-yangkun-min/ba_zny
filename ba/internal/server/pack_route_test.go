package server

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestPackPublicRoutesSelectSpecificHandler(t *testing.T) {
	table := append([]route(nil), routes...)
	for i := range table {
		path := table[i].path
		table[i].handler = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.Header().Set("Selected-Route", path) })
	}
	for _, test := range []struct{ method, path, selected string }{
		{"POST", adminStylesPath, adminStylesPath},
		{"DELETE", adminStylesPath + "/shared", adminStylePath},
		{"GET", unitPath, unitPath},
		{"PATCH", unitPath, unitPath},
		{"GET", unitPath + "/export", unitPath + "/export"},
		{"POST", unitPath + "/import", unitPath + "/import"},
		{"POST", unitPath + "/resume", unitPath + "/resume"},
		{"POST", unitPath + "/pause", unitPath + "/pause"},
		{"GET", "/api/styles", stylesPath},
		{"POST", "/api/styles/full/select", styleSelectPath},
		{"POST", "/api/styles/reset", stylesPath + "/reset"},
		{"GET", "/api/styles/clean/files/preview.png", styleFilesPath},
		{"POST", "/api/packs/cases/events", packEventsPath},
		{"POST", "/api/hooks/packs/case-desk/events", packHookPath},
		{"GET", "/api/packs/case-desk/hook-key", packHookKeyPath},
		{"POST", "/api/packs/case-desk/hook-key", packHookKeyPath},
		{"DELETE", "/api/packs/case-desk/simulated-records/cases", packSimulatedRecordsPath},
		{"GET", "/api/packs/cases/events/one", packEventPath},
		{"GET", "/api/packs/cases/records/cases", packRecordsPath},
		{"POST", "/api/packs/cases/records/cases", packRecordsPath},
		{"PUT", "/api/packs/cases/records/cases/one", packRecordPath},
		{"DELETE", "/api/packs/cases/records/cases/one", packRecordPath},
		{"GET", "/api/packs/cases/sessions/by-tag?tag=case:1", packSessionByTagPath},
		{"GET", "/api/packs/cases/sessions/example/membership", packSessionMembershipPath},
		{"POST", "/api/packs/cases/sessions", packSessionCreatePath},
		{"GET", "/api/packs/cases/sessions/example/status", packSessionStatusPath},
	} {
		t.Run(test.method+test.path, func(t *testing.T) {
			r := httptest.NewRequest(test.method, test.path, nil)
			h := goHandlerIn(table, r)
			if h == nil {
				t.Fatal("route missing")
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if got := w.Header().Get("Selected-Route"); got != test.selected {
				t.Fatalf("selected %s, want %s", got, test.selected)
			}
		})
	}
	for _, path := range []string{"/api/packs", "/api/packs/case-desk/enable", "/api/packs/case-desk/disable", "/api/packs/import", "/api/admin/library", unitPath + "/enable", unitPath + "/disable", unitPath + "/rollback", unitPath} {
		req := httptest.NewRequest(http.MethodPost, path, nil)
		if goHandlerIn(table, req) != nil {
			t.Errorf("retired route still bound: %s", path)
		}
	}

}
