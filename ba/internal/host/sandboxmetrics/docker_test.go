package sandboxmetrics

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestReadOnlySamplingCountersAndUnknownFirstSample(t *testing.T) {
	calls := 0
	stamp := time.Now().UTC()
	cpu := uint64(1e9)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if r.Method != "GET" {
			t.Error("mutating Docker request")
		}
		switch {
		case r.URL.Path == "/containers/json":
			if !strings.Contains(r.URL.Query().Get("filters"), "blade.host_id=node") {
				t.Error("missing ownership filter")
			}
			json.NewEncoder(w).Encode([]any{map[string]any{"Id": "c", "State": "running", "Labels": map[string]string{"blade.user_id": "u", "blade.persistent": "true"}}})
		case strings.HasSuffix(r.URL.Path, "/stats"):
			json.NewEncoder(w).Encode(map[string]any{"read": stamp, "cpu_stats": map[string]any{"cpu_usage": map[string]any{"total_usage": cpu}}, "memory_stats": map[string]any{"usage": 1000, "stats": map[string]uint64{"inactive_file": 100}}, "blkio_stats": map[string]any{"io_service_bytes_recursive": []any{map[string]any{"Op": "Read", "Value": cpu}}}})
		case r.URL.Path == "/containers/c/json":
			w.Write([]byte(`{"HostConfig":{"Memory":2000}}`))
		default:
			t.Errorf("unexpected endpoint %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	c := &Client{http: server.Client(), base: server.URL, node: "node", previous: map[string]counters{}}
	first, e := c.Collect(context.Background())
	if e != nil {
		t.Fatal(e)
	}
	if first[0].Sample.CPU != nil {
		t.Fatal("first sample invented CPU")
	}
	stamp = stamp.Add(5 * time.Second)
	cpu += 10e9
	second, e := c.Collect(context.Background())
	if e != nil {
		t.Fatal(e)
	}
	v := second[0].Sample
	if v.CPU == nil || *v.CPU != 2 || v.Memory == nil || *v.Memory != 900 || *v.Limit != 2000 {
		t.Fatalf("bad counters %+v", v)
	}
	if calls != 5 {
		t.Fatal(calls)
	}
}
