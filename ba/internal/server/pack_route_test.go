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
		{"GET", "/api/styles", stylesPath},
		{"POST", "/api/styles/full/select", styleSelectPath},
		{"POST", "/api/styles/reset", stylesPath + "/reset"},
		{"GET", "/api/styles/clean/files/preview.png", styleFilesPath},
		{"POST", "/api/packs/cases/events", packEventsPath},
		{"GET", "/api/packs/cases/events/one", packEventPath},
		{"GET", "/api/packs/cases/records/cases", packRecordsPath},
		{"POST", "/api/packs/cases/records/cases", packRecordsPath},
		{"DELETE", "/api/packs/cases/records/cases/one", packRecordPath},
		{"GET", "/api/packs/cases/sessions/by-tag?tag=case:1", packSessionByTagPath},
		{"POST", "/api/packs/cases/enable", packActionPath},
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
}
