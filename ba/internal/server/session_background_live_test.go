//go:build integration

package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/authtest"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

// Requires the explicitly supplied disposable BSS fixture; creates only tasks
// below its supplied bind-mounted home and never starts or wakes a sandbox.
func TestBackgroundLiveBSS(t *testing.T) {
	file := os.Getenv("BA_BACKGROUND_LIVE_INFO")
	if file == "" {
		t.Skip("set BA_BACKGROUND_LIVE_INFO to disposable BSS fixture info.json")
	}
	var info struct{ GRPC, Panel, Subject, Token, Root string }
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(data, &info); err != nil {
		t.Fatal(err)
	}
	t.Setenv("BLADE_SANDBOX_CLUSTER_URL", "")
	t.Setenv("BLADE_SERVICE_SANDBOX_URL", info.GRPC)
	t.Setenv("BLADE_SERVICE_SANDBOX_PANEL_URL", info.Panel)
	t.Setenv("BLADE_SANDBOX_SERVICE_TOKEN", info.Token)
	f := newBrowserFixture(t, func(http.ResponseWriter, *http.Request) { t.Error("unexpected panel") })
	if _, err = f.db.Exec(`CREATE TABLE oauth_accounts(user_id TEXT,provider TEXT,provider_user_id TEXT);INSERT INTO oauth_accounts VALUES('alice','casdoor',?)`, info.Subject); err != nil {
		t.Fatal(err)
	}
	h, _ := backgroundTestHandler(t)
	if err = os.MkdirAll(filepath.Join(h.versions.workspace, "users"), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.Symlink(filepath.Join(info.Root, "home"), filepath.Join(h.versions.workspace, "users", "alice")); err != nil {
		t.Fatal(err)
	}
	h.command = func(user string, task *runner.BackgroundTask) runner.BackgroundCommand {
		return backgroundBSSCommand(f.db, false, user, task)
	}
	who := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "Bearer owner" {
			fmt.Fprint(w, `{"user_id":"alice"}`)
		} else {
			fmt.Fprint(w, `{"user_id":"bob"}`)
		}
	}))
	defer who.Close()
	client, _ := authtest.NewClient(who.URL, who.Client())
	if _, err = f.db.Exec(`INSERT INTO sessions VALUES('session-1','alice',true)`); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	for _, path := range []string{backgroundPath, backgroundPath + "/{task_id}"} {
		mux.Handle("GET "+path, auth.RequireOwnedSession(client, f.db, h))
	}
	mux.Handle("POST "+backgroundPath+"/{task_id}/stop", auth.RequireOwnedSession(client, f.db, h))
	server := httptest.NewServer(mux)
	defer server.Close()
	request := func(method, path, token string) (int, map[string]any) {
		t.Helper()
		r, _ := http.NewRequest(method, server.URL+path, nil)
		r.Header.Set("Authorization", "Bearer "+token)
		response, e := server.Client().Do(r)
		if e != nil {
			t.Fatal(e)
		}
		defer response.Body.Close()
		var value map[string]any
		json.NewDecoder(response.Body).Decode(&value)
		return response.StatusCode, value
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	service, _, err := h.service(ctx, backgroundRequest{SessionID: "session-1", UserID: "alice"}, false)
	if err != nil {
		t.Fatal(err)
	}
	if os.Getenv("BA_BACKGROUND_LIVE_DORMANT") == "1" {
		task := filepath.Join(service.Root, "bg-dormant")
		os.MkdirAll(task, 0700)
		defer os.RemoveAll(task)
		os.WriteFile(filepath.Join(task, "meta.json"), []byte(`{"id":"bg-dormant","run_nonce":"dormant","created_at":1}`), 0600)
		os.WriteFile(filepath.Join(task, "pgid"), []byte("12345"), 0600)
		code, result := request("POST", "/api/sessions/session-1/background-tasks/bg-dormant/stop", "owner")
		if code != 200 || result["ok"] != false || result["reason"] != "probe_unknown" {
			t.Fatalf("dormant %d %+v", code, result)
		}
		return
	}
	for _, mode := range []string{"TERM", "KILL"} {
		id := "bg-live-" + strings.ToLower(mode)
		nonce := "nonce-" + mode
		dir := "/root/.blade/runtime/session-1/bg_logs/" + id
		program := `import os,sys,time,json,signal
id,nonce,path,mode=sys.argv[1:]
def stop(signum,frame):
 if mode=='KILL': return
 with open(path+'/result.json','w') as f: json.dump({'run_nonce':nonce,'exit_code':143,'signal_forwarded':True,'ended_at':time.time()},f)
 os._exit(0)
signal.signal(signal.SIGTERM,stop)
while True: time.sleep(0.05)
`
		// JSON escaping is also valid Python string literal syntax for this ASCII program.
		literal, _ := json.Marshal(program)
		script := fmt.Sprintf("python3 - <<'PY'\nimport os,json,subprocess,time\np=%q\nos.makedirs(p,exist_ok=True)\nwith open(p+'/meta.json','w') as f: json.dump({'id':%q,'run_nonce':%q,'command':'live fixture','created_at':time.time()},f)\nlog=open(p+'/combined.log','w');log.write('fixture ready\\n');log.flush()\npid=subprocess.Popen(['python3','-c',%s,%q,%q,p,%q],start_new_session=True,stdin=subprocess.DEVNULL,stdout=log,stderr=log).pid\nwith open(p+'/pgid','w') as f: f.write(str(pid))\nprint(pid)\nPY", dir, id, nonce, string(literal), id, nonce, mode)
		out, e := service.Command(ctx, script)
		if e != nil {
			t.Fatal(e)
		}
		t.Logf("%s process group %s", mode, strings.TrimSpace(out))
		hostTask := filepath.Join(service.Root, id)
		defer os.RemoveAll(hostTask)
		// A command response may precede exec; confirm the task identity before stopping.
		for deadline := time.Now().Add(5 * time.Second); ; {
			out, e = service.Command(ctx, "python3 - "+strings.TrimSpace(out)+" <<'PY'\nimport sys\nprint(open('/proc/'+sys.argv[1]+'/cmdline','rb').read().decode().replace('\\0',' '))\nPY")
			if e != nil {
				t.Fatal(e)
			}
			if strings.Contains(out, id+" "+nonce) {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("wrapper not ready", out)
			}
			t.Fatal("unexpected wrapper", out)
		}
		code, detail := request("GET", "/api/sessions/session-1/background-tasks/"+id+"?tail=1", "owner")
		if code != 200 || detail["status"] != "running" || detail["output"] != "fixture ready" {
			t.Fatalf("detail %d %+v", code, detail)
		}
		code, _ = request("POST", "/api/sessions/session-1/background-tasks/"+id+"/stop", "other")
		if code != 403 {
			t.Fatalf("nonowner %d", code)
		}
		started := time.Now()
		code, result := request("POST", "/api/sessions/session-1/background-tasks/"+id+"/stop", "owner")
		if code != 200 || result["ok"] != true {
			t.Fatalf("stop %s %d %+v", mode, code, result)
		}
		task := result["task"].(map[string]any)
		if task["status"] != "cancelled" {
			t.Fatalf("stop %s %+v", mode, result)
		}
		t.Logf("%s confirmed stop in %s", mode, time.Since(started))
	}
}
