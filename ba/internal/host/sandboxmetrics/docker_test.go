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
			if !strings.Contains(r.URL.Query().Get("filters"), "blade.sandbox_type") {
				t.Error("missing sandbox filter")
			}
			json.NewEncoder(w).Encode([]any{map[string]any{"Id": "c", "State": "running", "Labels": map[string]string{"blade.host_id": "node", "blade.user_id": "u", "blade.persistent": "true"}}})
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

func TestLegacyOwnershipRequiresDeploymentMountAndUser(t *testing.T) {
	fixtures := `[
      {"Id":"ours","State":"exited","Labels":{"blade.host_id":"node"}},
      {"Id":"legacy","State":"exited","Labels":{"blade.persistent":"true","blade.user_id":"u"},"Mounts":[{"Source":"/deployment/workspace/.builtin-skills","Destination":"/root/.agents/skills"}]},
      {"Id":"other-node","State":"exited","Labels":{"blade.host_id":"other","blade.persistent":"true","blade.user_id":"u"},"Mounts":[{"Source":"/deployment/workspace/.builtin-skills","Destination":"/root/.agents/skills"}]},
      {"Id":"other-mount","State":"exited","Labels":{"blade.persistent":"true","blade.user_id":"u"},"Mounts":[{"Source":"/another/workspace/.builtin-skills","Destination":"/root/.agents/skills"}]},
      {"Id":"no-user","State":"exited","Labels":{"blade.persistent":"true"},"Mounts":[{"Source":"/deployment/workspace/.builtin-skills","Destination":"/root/.agents/skills"}]},
      {"Id":"deploy","State":"exited","Labels":{"blade.host_id":"node","blade.deploy":"true"}}
    ]`
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Path != "/containers/json" {
			t.Errorf("unexpected request %s", r.URL.Path)
		}
		w.Write([]byte(fixtures))
	}))
	defer server.Close()
	c := &Client{http: server.Client(), base: server.URL, node: "node", hostWorkspace: "/deployment/workspace", previous: map[string]counters{}}
	got, err := c.Collect(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].ID != "ours" || got[1].ID != "legacy" {
		t.Fatalf("ownership leaked or lost: %+v", got)
	}
	c.hostWorkspace = ""
	got, err = c.Collect(context.Background())
	if err != nil || len(got) != 1 || got[0].ID != "ours" {
		t.Fatalf("unknown mount must fail closed: %+v %v", got, err)
	}
}

func TestInspectWorkspaceAcceptsDockerStateObject(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/containers/ba/json" {
			t.Fatalf("unexpected path %s", r.URL.Path)
		}
		w.Write([]byte(`{"Id":"ba","State":{"Status":"running","Running":true},"Mounts":[{"Source":"/deployment/workspace","Destination":"/app/workspace"}]}`))
	}))
	defer server.Close()
	c := &Client{http: server.Client(), base: server.URL}
	c.resolveContainerWorkspace(context.Background(), "ba", "/app/workspace")
	if c.hostWorkspace != "/deployment/workspace" {
		t.Fatalf("inspect lost workspace: %q", c.hostWorkspace)
	}
}
