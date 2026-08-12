package pbclient

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
)

func TestListCollectionsFetchesEveryPage(t *testing.T) {
	var requestedPages []int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		page, err := strconv.Atoi(r.URL.Query().Get("page"))
		if err != nil {
			http.Error(w, "invalid page", http.StatusBadRequest)
			return
		}
		requestedPages = append(requestedPages, page)
		if r.URL.Query().Get("perPage") != "500" {
			http.Error(w, "invalid perPage", http.StatusBadRequest)
			return
		}
		_, _ = fmt.Fprintf(
			w,
			`{"page":%d,"perPage":500,"totalItems":2,"totalPages":2,"items":[{"name":"page-%d","type":"base"}]}`,
			page,
			page,
		)
	}))
	defer server.Close()

	client, err := New(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	cols, err := client.ListCollections()
	if err != nil {
		t.Fatal(err)
	}
	if len(cols) != 2 || cols[0].Name != "page-1" || cols[1].Name != "page-2" {
		t.Fatalf("collections = %+v", cols)
	}
	if len(requestedPages) != 2 || requestedPages[0] != 1 || requestedPages[1] != 2 {
		t.Fatalf("requested pages = %v, want [1 2]", requestedPages)
	}
}
