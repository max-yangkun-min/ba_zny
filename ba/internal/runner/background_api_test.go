package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestBackgroundPythonStateContract(t *testing.T) {
	data, err := os.ReadFile("testdata/background_api_states.json")
	if err != nil {
		t.Fatal(err)
	}
	var matrix struct {
		Cases []struct {
			Name, Probe string
			Now         float64
			Files       map[string]json.RawMessage
			Expected    struct {
				Status   string
				Exit     *int    `json:"exit_code"`
				Failure  *string `json:"failure_reason"`
				Terminal bool
			}
		}
	}
	if err = json.Unmarshal(data, &matrix); err != nil {
		t.Fatal(err)
	}
	for _, test := range matrix.Cases {
		t.Run(test.Name, func(t *testing.T) {
			root := t.TempDir()
			dir := filepath.Join(root, "bg-contract")
			if err := os.Mkdir(dir, 0700); err != nil {
				t.Fatal(err)
			}
			for name, content := range test.Files {
				var text string
				if json.Unmarshal(content, &text) == nil {
					content = []byte(text)
				}
				if err := os.WriteFile(filepath.Join(dir, name), content, 0600); err != nil {
					t.Fatal(err)
				}
			}
			snap, err := (BackgroundService{Root: root}).snapshot("bg-contract", test.Probe, test.Now)
			if err != nil {
				t.Fatal(err)
			}
			failure := ""
			if test.Expected.Failure != nil {
				failure = *test.Expected.Failure
			}
			if snap.Status != test.Expected.Status || snap.Failure != failure || snap.terminal() != test.Expected.Terminal {
				t.Fatalf("snapshot=%+v expected=%+v", snap, test.Expected)
			}
			var exit *int
			if snap.Result != nil {
				exit = snap.Result.ExitCode
			}
			if (exit == nil) != (test.Expected.Exit == nil) || exit != nil && *exit != *test.Expected.Exit {
				t.Fatalf("exit=%v expected=%v", exit, test.Expected.Exit)
			}
		})
	}
}
func TestBackgroundPublicUnindexedAndUnknownStop(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "bg-a")
	os.Mkdir(dir, 0700)
	os.WriteFile(filepath.Join(dir, "meta.json"), []byte(`{"id":"bg-a","created_at":1,"run_nonce":"nonce"}`), 0600)
	os.WriteFile(filepath.Join(dir, "pgid"), []byte("123"), 0600)
	os.WriteFile(filepath.Join(dir, "notified"), nil, 0600)
	os.WriteFile(filepath.Join(dir, "combined.log"), []byte("甲\r\n乙\nlast"), 0600)
	service := BackgroundService{Root: root, Command: func(context.Context, string) (string, error) { return "unknown", nil }}
	list, err := service.List(context.Background(), false)
	if err != nil || len(list) != 1 {
		t.Fatalf("list %v %v", list, err)
	}
	detail, err := service.Detail(context.Background(), "bg-a", 2, false)
	if err != nil || detail["output"] != "乙\nlast" || detail["output_lines_count"] != 2 {
		t.Fatalf("detail %v %v", detail, err)
	}
	zero, err := service.Detail(context.Background(), "bg-a", 0, false)
	if err != nil || zero["output"] != "" {
		t.Fatalf("tail0 %v %v", zero, err)
	}
	result, err := service.Stop(context.Background(), "bg-a", "user_stop", false)
	if err != nil || result["ok"] != false || result["reason"] != "probe_unknown" {
		t.Fatalf("stop %v %v", result, err)
	}
	if _, err = os.Stat(filepath.Join(dir, "result.synthesized.json")); !os.IsNotExist(err) {
		t.Fatal("unknown persisted terminal")
	}
}

func stopFixture(t *testing.T) (BackgroundService, string) {
	t.Helper()
	root := t.TempDir()
	dir := filepath.Join(root, "bg-stop")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for name, value := range map[string]string{"meta.json": `{"id":"bg-stop","created_at":1,"run_nonce":"nonce"}`, "pgid": "123"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	return BackgroundService{Root: root}, dir
}
func TestBackgroundStopConfirmation(t *testing.T) {
	for _, mode := range []string{"survives", "result", "kill", "mismatch", "unknown", "terminal", "starting"} {
		t.Run(mode, func(t *testing.T) {
			service, dir := stopFixture(t)
			signals := []string{}
			alive := true
			if mode == "terminal" {
				os.WriteFile(filepath.Join(dir, "result.json"), []byte(`{"exit_code":0,"run_nonce":"nonce","ended_at":2}`), 0600)
			}
			if mode == "starting" {
				os.Remove(filepath.Join(dir, "pgid"))
				os.WriteFile(filepath.Join(dir, "meta.json"), []byte(fmt.Sprintf(`{"id":"bg-stop","created_at":%f,"run_nonce":"nonce"}`, float64(time.Now().UnixNano())/1e9)), 0600)
			}
			service.Command = func(ctx context.Context, script string) (string, error) {
				if !strings.Contains(script, "'bg-stop nonce'") {
					t.Fatal("identity missing")
				}
				sig := ""
				if strings.Contains(script, "'TERM'") {
					sig = "TERM"
				}
				if strings.Contains(script, "'KILL'") {
					sig = "KILL"
				}
				if sig != "" {
					signals = append(signals, sig)
				}
				if mode == "unknown" {
					return "", errors.New("unreachable")
				}
				if mode == "mismatch" {
					return "mismatch", nil
				}
				if mode == "result" && sig == "TERM" {
					os.WriteFile(filepath.Join(dir, "result.json"), []byte(`{"exit_code":143,"signal_forwarded":true,"run_nonce":"nonce","ended_at":2}`), 0600)
					alive = false
				}
				if mode == "kill" && sig == "KILL" {
					alive = false
				}
				if !alive {
					return "mismatch", nil
				}
				return "match", nil
			}
			result, err := service.stop(context.Background(), "bg-stop", "user_stop", false, 0, 0, 0)
			if err != nil {
				t.Fatal(err)
			}
			expected := mode != "survives" && mode != "unknown" && mode != "starting"
			if result["ok"] != expected {
				t.Fatalf("result=%v signals=%v", result, signals)
			}
			if (mode == "mismatch" || mode == "unknown" || mode == "terminal" || mode == "starting") && len(signals) != 0 {
				t.Fatalf("unsafe signals %v", signals)
			}
			if mode == "kill" && strings.Join(signals, ",") != "TERM,KILL" {
				t.Fatal(signals)
			}
		})
	}
}
func TestBackgroundStopCancellationPreservesRequest(t *testing.T) {
	service, dir := stopFixture(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := service.Stop(ctx, "bg-stop", "user_stop", false)
	if !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if _, err = os.Stat(filepath.Join(dir, "stop_request.json")); err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(filepath.Join(dir, "result.synthesized.json")); !os.IsNotExist(err) {
		t.Fatal("cancel marked terminal")
	}
}

func TestBackgroundLogPythonReplacementAndWindow(t *testing.T) {
	service, dir := stopFixture(t)
	data := append([]byte("prefix\n"), []byte{0xff, 0xfe, 0xe2, 0x82}...)
	data = append(data, []byte("\r\nlast\rfinal\u2028tail")...)
	if err := os.WriteFile(filepath.Join(dir, "combined.log"), data, 0600); err != nil {
		t.Fatal(err)
	}
	output, count, err := service.log("bg-stop", 4, true)
	if err != nil || output != "���\nlast\nfinal\ntail" || count != 2 {
		t.Fatalf("output=%q count=%d err=%v", output, count, err)
	}
	data = append([]byte(strings.Repeat("x", 2<<20)), []byte("\n中文\nlast\n")...)
	os.WriteFile(filepath.Join(dir, "combined.log"), data, 0600)
	output, count, err = service.log("bg-stop", 2, true)
	if err != nil || output != "中文\nlast" || count != 3 {
		t.Fatalf("window %q count%d err%v", output, count, err)
	}
}

func TestBackgroundQueryPersistsLostAndLateResultCorrectsIt(t *testing.T) {
	service, dir := stopFixture(t)
	calls := 0
	service.Command = func(context.Context, string) (string, error) { calls++; return "mismatch", nil }
	detail, err := service.Detail(context.Background(), "bg-stop", 1, false)
	if err != nil || detail["status"] != "lost" || calls != 1 {
		t.Fatalf("detail=%v err=%v calls=%d", detail, err, calls)
	}
	service.Command = func(context.Context, string) (string, error) {
		t.Fatal("terminal query probed sandbox")
		return "", nil
	}
	if _, err = service.List(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(dir, "result.json"), []byte(`{"exit_code":0,"run_nonce":"nonce","ended_at":2}`), 0600)
	detail, err = service.Detail(context.Background(), "bg-stop", 1, false)
	if err != nil || detail["status"] != "succeeded" {
		t.Fatalf("late result %v %v", detail, err)
	}
}

func TestBackgroundStopAllFiltersOwnerWithoutNotificationIndex(t *testing.T) {
	service, dir := stopFixture(t)
	for _, task := range []struct{ id, owner string }{{"bg-stop", "child"}, {"bg-other", "root"}} {
		target := filepath.Join(service.Root, task.id)
		os.MkdirAll(target, 0700)
		os.WriteFile(filepath.Join(target, "meta.json"), []byte(fmt.Sprintf(`{"id":%q,"owner":%q,"run_nonce":"nonce","created_at":1}`, task.id, task.owner)), 0600)
		os.WriteFile(filepath.Join(target, "pgid"), []byte("123"), 0600)
	}
	service.Command = func(context.Context, string) (string, error) { return "mismatch", nil }
	result, err := service.StopAll(context.Background(), "session_teardown", "child", false)
	if err != nil || len(result) != 1 || result[0]["ok"] != true {
		t.Fatalf("results %v %v", result, err)
	}
	if _, err = os.Stat(filepath.Join(dir, "stop_request.json")); err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(filepath.Join(service.Root, "bg-other", "stop_request.json")); !os.IsNotExist(err) {
		t.Fatal("stopped another owner")
	}
}
