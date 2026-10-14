package sandbox

import (
	"archive/tar"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestConcurrentSessionsPrepareOneUserContainer(t *testing.T) {
	workspace, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	asset := filepath.Join(workspace, "blade")
	if err := os.WriteFile(asset, []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	created, started, installed := 0, 0, 0
	ready, bootstrap := false, false
	installedDigest := ""
	exitCode, bootstraps := 0, 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == "GET" && r.URL.Path == "/info":
			fmt.Fprint(w, `{"NCPU":4}`)
		case r.Method == "GET" && strings.HasPrefix(r.URL.Path, "/containers/"):
			if created == 0 {
				w.WriteHeader(404)
				fmt.Fprint(w, `{"message":"missing"}`)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"Id": "container", "Config": map[string]any{"Labels": map[string]string{"blade.user_id": "alice", "blade.host_id": "test-host", "blade.sandbox_type": "default", "blade.persistent": "true"}}, "State": map[string]bool{"Running": started > 0}, "Mounts": []map[string]any{{"Source": workspace, "Destination": "/root", "RW": true}}, "HostConfig": map[string]any{"PortBindings": map[string]any{"9224/tcp": []map[string]string{{"HostPort": "31002"}}}}, "NetworkSettings": map[string]any{"Ports": map[string]any{"9224/tcp": []map[string]string{{"HostIp": "127.0.0.1", "HostPort": "31002"}}, "9225/tcp": []map[string]string{{"HostIp": "127.0.0.1", "HostPort": "31001"}}}}})
		case r.URL.Path == "/containers/create":
			created++
			fmt.Fprint(w, `{"Id":"container"}`)
		case r.URL.Path == "/containers/container/update":
			fmt.Fprint(w, `{}`)
		case r.URL.Path == "/containers/container/start":
			started++
			w.WriteHeader(204)
		case strings.HasSuffix(r.URL.Path, "/archive"):
			installed++
			tr := tar.NewReader(r.Body)
			_, _ = tr.Next()
			hash := sha256.New()
			_, _ = io.Copy(hash, tr)
			installedDigest = fmt.Sprintf("%x", hash.Sum(nil))
			w.WriteHeader(200)
		case strings.HasSuffix(r.URL.Path, "/exec"):
			var input struct{ Cmd []string }
			_ = json.NewDecoder(r.Body).Decode(&input)
			command := strings.Join(input.Cmd, " ")
			bootstrap = strings.Contains(command, "nohup /usr/local/bin/blade daemon")
			exitCode = 0
			if strings.Contains(command, "sha256sum") && (installedDigest == "" || !strings.Contains(command, installedDigest)) {
				exitCode = 1
			}
			fmt.Fprint(w, `{"Id":"exec"}`)
		case r.URL.Path == "/exec/exec/start":
			if bootstrap {
				ready = true
				bootstraps++
			}
			w.WriteHeader(200)
		case r.URL.Path == "/exec/exec/json":
			fmt.Fprintf(w, `{"Running":false,"ExitCode":%d}`, exitCode)
		default:
			t.Errorf("unexpected call %s %s", r.Method, r.URL.Path)
			w.WriteHeader(500)
		}
	}))
	defer server.Close()
	t.Setenv("DOCKER_HOST", strings.Replace(server.URL, "http://", "tcp://", 1))
	t.Setenv("DOCKER_TLS_VERIFY", "")
	spec := Spec{Persistent: true, Name: "blade-user-alice-default", HostID: "test-host", Image: "sandbox", Memory: "8g", PublishHost: "127.0.0.1", Mounts: []Mount{{Source: workspace, Target: "/root"}}, Assets: []Asset{{Source: asset, Target: "bin/blade", Mode: 0755}}}
	probe := func(context.Context, Binding, string) error {
		mu.Lock()
		defer mu.Unlock()
		if !ready {
			return fmt.Errorf("not ready")
		}
		return nil
	}
	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := Prepare(canceled, spec, "alice", "canceled", workspace, func(string) (string, error) { return "token", nil }, probe); err == nil {
		t.Fatal("canceled preparation succeeded")
	}
	var wg sync.WaitGroup
	for i := 0; i < 5; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			b, err := Prepare(context.Background(), spec, "alice", fmt.Sprint(i), workspace, func(string) (string, error) { return "token", nil }, probe)
			if err != nil || b.ContainerID != "container" {
				t.Errorf("binding=%+v err=%v", b, err)
			}
		}(i)
	}
	wg.Wait()
	if created != 1 || started != 1 || installed != 1 {
		t.Fatalf("created=%d started=%d installed=%d", created, started, installed)
	}
	// A leftover desktop mirror port must not block reuse or asset updates.
	// A healthy daemon still needs changed CLI assets after a platform upgrade.
	if err := os.WriteFile(asset, []byte("upgraded"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := Prepare(context.Background(), spec, "alice", "after-upgrade", workspace, func(string) (string, error) { return "token", nil }, probe); err != nil {
		t.Fatal(err)
	}
	if installed != 2 || bootstraps != 1 || created != 1 || started != 1 {
		t.Fatalf("upgrade installed=%d bootstraps=%d created=%d started=%d", installed, bootstraps, created, started)
	}
}

func TestPrepareRejectsDifferentTemporaryIdentity(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"blade.host_id", "blade.user_id", "blade.session_id", "blade.persistent", "blade.sandbox_type"} {
		t.Run(field, func(t *testing.T) {
			labels := map[string]string{"blade.host_id": "host", "blade.user_id": "alice", "blade.session_id": "batch", "blade.persistent": "false", "blade.sandbox_type": "default"}
			labels[field] = "different"
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "GET" {
					t.Errorf("identity rejection mutated Docker: %s", r.Method)
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"Id": "container", "Config": map[string]any{"Labels": labels}, "Mounts": []map[string]any{{"Source": root, "Destination": "/root", "RW": true}}})
			}))
			defer server.Close()
			t.Setenv("DOCKER_HOST", strings.Replace(server.URL, "http://", "tcp://", 1))
			t.Setenv("DOCKER_TLS_VERIFY", "")
			spec := Spec{Name: "batch", HostID: "host", Mounts: []Mount{{Source: root, Target: "/root"}}}
			if _, err := Prepare(context.Background(), spec, "alice", "batch", root, func(string) (string, error) { t.Fatal("issued token for wrong container"); return "", nil }, func(context.Context, Binding, string) error { t.Fatal("probed wrong container"); return nil }); err == nil {
				t.Fatal("adopted another identity")
			} else if field == "blade.host_id" && !strings.Contains(err.Error(), "所属节点与当前服务不一致") {
				t.Fatalf("wrong node was reported as a user mismatch: %v", err)
			}
		})
	}
}

func TestPrepareRejectsMissingNodeWithoutChangingContainer(t *testing.T) {
	for _, tc := range []struct {
		name       string
		persistent bool
		running    bool
		different  string
	}{
		{name: "persistent_stopped", persistent: true},
		{name: "persistent_running", persistent: true, running: true},
		{name: "temporary_stopped"},
		{name: "temporary_running", running: true},
		{name: "other_user", persistent: true, different: "blade.user_id"},
		{name: "other_type", persistent: true, different: "blade.sandbox_type"},
		{name: "other_lifecycle", persistent: true, different: "blade.persistent"},
		{name: "other_session", different: "blade.session_id"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root, err := filepath.EvalSymlinks(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			labels := map[string]string{"blade.user_id": "alice", "blade.sandbox_type": "default", "blade.persistent": fmt.Sprint(tc.persistent), "blade.session_id": "batch"}
			if tc.different != "" {
				labels[tc.different] = "different"
			}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "GET" {
					t.Errorf("identity rejection changed Docker: %s %s", r.Method, r.URL.Path)
					w.WriteHeader(500)
					return
				}
				if r.URL.Path != "/containers/fixture/json" {
					// Host mount mapping probes whether this process itself is in Docker.
					w.WriteHeader(404)
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"Id": "container", "Config": map[string]any{"Labels": labels}, "State": map[string]bool{"Running": tc.running}})
			}))
			defer server.Close()
			t.Setenv("DOCKER_HOST", strings.Replace(server.URL, "http://", "tcp://", 1))
			t.Setenv("DOCKER_TLS_VERIFY", "")
			spec := Spec{Name: "fixture", HostID: "host", Persistent: tc.persistent}
			binding, err := Prepare(context.Background(), spec, "alice", "batch", root,
				func(string) (string, error) { t.Fatal("issued token for unverified container"); return "", nil },
				func(context.Context, Binding, string) error { t.Fatal("probed unverified container"); return nil })
			if err == nil || binding != (Binding{}) {
				t.Fatalf("adopted unverified container: %+v, %v", binding, err)
			}
			if tc.different != "" {
				if err.Error() != "沙盒身份与当前用户不一致" {
					t.Fatalf("missing node masked another identity mismatch: %v", err)
				}
			} else if !strings.Contains(err.Error(), "缺少节点归属标识") || !strings.Contains(err.Error(), "保留数据") {
				t.Fatalf("missing recovery guidance: %v", err)
			}
		})
	}
}

func TestPrepareRejectsRemovedApplicationMounts(t *testing.T) {
	for _, target := range []string{"/opt/apps", "/opt/apps/licensed"} {
		t.Run(target, func(t *testing.T) {
			root, err := filepath.EvalSymlinks(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "GET" {
					t.Errorf("revoked mount rejection mutated Docker: %s", r.Method)
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"Id": "container", "Config": map[string]any{"Labels": map[string]string{"blade.host_id": "host", "blade.user_id": "alice", "blade.persistent": "true", "blade.sandbox_type": "default"}}, "Mounts": []map[string]any{{"Source": root, "Destination": "/root", "RW": true}, {"Source": root, "Destination": target, "RW": false}}})
			}))
			defer server.Close()
			t.Setenv("DOCKER_HOST", strings.Replace(server.URL, "http://", "tcp://", 1))
			t.Setenv("DOCKER_TLS_VERIFY", "")
			spec := Spec{Name: "user", HostID: "host", Persistent: true, Mounts: []Mount{{Source: root, Target: "/root"}}}
			if _, err := Prepare(context.Background(), spec, "alice", "session", root, func(string) (string, error) { t.Fatal("issued token for a revoked mount"); return "", nil }, func(context.Context, Binding, string) error { t.Fatal("probed a revoked mount"); return nil }); err == nil || !strings.Contains(err.Error(), "应用配置") {
				t.Fatalf("adopted removed application mount: %v", err)
			}
		})
	}
}

func TestPrepareLegacySkillsMount(t *testing.T) {
	for _, tc := range []struct {
		name, drift, wantError                             string
		running, paused, temporary, removeConflict, volume bool
	}{
		{name: "running", running: true},
		{name: "paused", running: true, paused: true},
		{name: "stopped"},
		{name: "stopped_volume", volume: true},
		{name: "home_drift", running: true, drift: "/root", wantError: "共享目录"},
		{name: "stopped_home_drift", drift: "/root", wantError: "共享目录"},
		{name: "control_drift", running: true, drift: "/control", wantError: "共享目录"},
		{name: "skills_source_drift", running: true, drift: "skills_source", wantError: "共享目录"},
		{name: "skills_mode_drift", running: true, drift: "skills_mode", wantError: "共享目录"},
		{name: "temporary", running: true, temporary: true, wantError: "共享目录"},
		{name: "revoked_app", drift: "/opt/apps", wantError: "应用配置"},
		{name: "started_before_remove", removeConflict: true, wantError: "Docker 返回 409"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root, err := filepath.EvalSymlinks(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			mounts := []map[string]any{{"Source": root, "Destination": "/root", "RW": true}, {"Source": root, "Destination": "/control", "RW": false}}
			switch tc.drift {
			case "/root":
				mounts[0]["Source"] = root + "/other"
			case "/control":
				mounts[1]["Source"] = root + "/other"
			case "skills_source", "skills_mode":
				source := root
				if tc.drift == "skills_source" {
					source += "/other"
				}
				mounts = append(mounts, map[string]any{"Source": source, "Destination": "/root/.agents/skills", "RW": tc.drift == "skills_mode"})
			case "/opt/apps":
				mounts = append(mounts, map[string]any{"Source": root, "Destination": tc.drift, "RW": false})
			}
			homeSource := root
			if tc.volume {
				homeSource = "user-home"
				mounts[0]["Name"] = homeSource
			}
			id, running, paused := "old", tc.running, tc.paused
			removed, created, started, mutations := 0, 0, 0, 0
			labels := map[string]string{"blade.host_id": "host", "blade.user_id": "alice", "blade.sandbox_type": "default", "blade.persistent": fmt.Sprint(!tc.temporary), "blade.session_id": "session"}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "GET" {
					mutations++
				}
				w.Header().Set("Content-Type", "application/json")
				switch {
				case r.Method == "GET" && r.URL.Path == "/info":
					fmt.Fprint(w, `{"NCPU":4}`)
				case r.Method == "GET" && strings.HasPrefix(r.URL.Path, "/containers/"):
					_ = json.NewEncoder(w).Encode(map[string]any{
						"Id": id, "Config": map[string]any{"Labels": labels}, "Mounts": mounts,
						"State":           map[string]bool{"Running": running, "Paused": paused},
						"NetworkSettings": map[string]any{"Ports": map[string]any{"9225/tcp": []map[string]string{{"HostIp": "127.0.0.1", "HostPort": "31001"}}}},
					})
				case r.Method == "DELETE":
					if r.URL.Path != "/containers/old" || r.URL.RawQuery != "" {
						t.Errorf("unsafe removal: %s", r.URL)
					}
					if tc.removeConflict {
						w.WriteHeader(409)
						fmt.Fprint(w, `{"message":"container is running"}`)
						return
					}
					removed++
					w.WriteHeader(204)
				case r.URL.Path == "/containers/create":
					var input struct{ HostConfig struct{ Binds []string } }
					if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
						t.Error(err)
					}
					binds := strings.Join(input.HostConfig.Binds, "\n")
					for _, bind := range []string{homeSource + ":/root:rw", root + ":/root/.agents/skills:ro"} {
						if !strings.Contains(binds, bind) {
							t.Errorf("missing preserved mount %s in %v", bind, input.HostConfig.Binds)
						}
					}
					created++
					id = "new"
					mounts = append(mounts, map[string]any{"Source": root, "Destination": "/root/.agents/skills", "RW": false})
					fmt.Fprint(w, `{"Id":"new"}`)
				case strings.HasSuffix(r.URL.Path, "/update"):
					fmt.Fprint(w, `{}`)
				case strings.HasSuffix(r.URL.Path, "/unpause"):
					paused = false
					w.WriteHeader(204)
				case strings.HasSuffix(r.URL.Path, "/start") && strings.HasPrefix(r.URL.Path, "/containers/"):
					started++
					running = true
					w.WriteHeader(204)
				case strings.HasSuffix(r.URL.Path, "/exec"):
					fmt.Fprint(w, `{"Id":"exec"}`)
				case r.URL.Path == "/exec/exec/start":
					w.WriteHeader(200)
				case r.URL.Path == "/exec/exec/json":
					fmt.Fprint(w, `{"Running":false,"ExitCode":0}`)
				default:
					t.Errorf("unexpected call %s %s", r.Method, r.URL.Path)
					w.WriteHeader(500)
				}
			}))
			defer server.Close()
			t.Setenv("DOCKER_HOST", strings.Replace(server.URL, "http://", "tcp://", 1))
			t.Setenv("DOCKER_TLS_VERIFY", "")
			spec := Spec{Name: "user", HostID: "host", Persistent: !tc.temporary, Memory: "1g", Mounts: []Mount{
				{Source: homeSource, Target: "/root", Volume: tc.volume}, {Source: root, Target: "/root/.agents/skills", Readonly: true}, {Source: root, Target: "/control", Readonly: true},
			}}
			binding, err := Prepare(context.Background(), spec, "alice", "session", root,
				func(string) (string, error) { return "token", nil }, func(context.Context, Binding, string) error { return nil })
			if tc.wantError != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantError) {
					t.Fatalf("binding=%+v err=%v", binding, err)
				}
				if removed != 0 || created != 0 || started != 0 {
					t.Fatalf("invalid container mutated: removed=%d created=%d started=%d", removed, created, started)
				}
				if !tc.removeConflict && mutations != 0 {
					t.Fatalf("rejected container received %d mutations", mutations)
				}
				return
			}
			wantID, wantChanges := "old", 0
			if !tc.running {
				wantID, wantChanges = "new", 1
			}
			if err != nil || binding.ContainerID != wantID || removed != wantChanges || created != wantChanges || started != wantChanges {
				t.Fatalf("binding=%+v err=%v removed=%d created=%d started=%d", binding, err, removed, created, started)
			}
		})
	}
}
