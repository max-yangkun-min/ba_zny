package hooksync

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"

	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/hubclient"
)

const validHook = `{"hooks":{"ChatStart":[{"hooks":[{"command":"exit 2"}]}]}}`

func testRoot(t *testing.T) string {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return root
}

func testZip(t *testing.T, path, content string, mode os.FileMode) []byte {
	t.Helper()
	var data bytes.Buffer
	zipper := zip.NewWriter(&data)
	member := &zip.FileHeader{Name: path}
	member.SetMode(mode)
	w, err := zipper.CreateHeader(member)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write([]byte(content)); err != nil {
		t.Fatal(err)
	}
	if err := zipper.Close(); err != nil {
		t.Fatal(err)
	}
	return data.Bytes()
}

func TestPackageRejectsUnsafeEntriesAndRules(t *testing.T) {
	for _, tc := range []struct {
		name string
		mode os.FileMode
	}{
		{"../hook.json", 0644}, {"/hook.json", 0644}, {"ok/../hook.json", 0644},
		{"hook.json", os.ModeSymlink | 0777}, {"hook.json", os.ModeSetuid | 0755},
	} {
		dir, err := directory(testRoot(t), false)
		if err != nil {
			t.Fatal(err)
		}
		err = unpack(context.Background(), testZip(t, tc.name, validHook, tc.mode), dir)
		dir.Close()
		if !errors.Is(err, ErrInvalid) {
			t.Fatalf("unsafe zip accepted %s %s: %v", tc.name, tc.mode, err)
		}
	}
	for _, raw := range []string{
		`{"hooks":{"ChatStart":[{"matcher":"(a+)+","hooks":[]}]}}`,
		`{"hooks":{"ChatStart":[{"matcher":null,"hooks":[]}]}}`,
		`{"hooks":{"ChatStart":[{"hooks":[{"command":"x","timeout":0}]}]}}`,
		`{"hooks":{"ChatStart":[{"hooks":[` + strings.Repeat(`{"command":"x"},`, 32) + `{"command":"x"}]}]}}`,
	} {
		if !errors.Is(validate([]byte(raw)), ErrInvalid) {
			t.Fatalf("accepted %s", raw)
		}
	}
}

func TestTrustedGenerationSurvivesFailedRefreshAndRejectsTamper(t *testing.T) {
	ctx := context.Background()
	root := testRoot(t)
	runtime := filepath.Join(root, "runtime", "s1")
	meta := filepath.Join(root, ".resource-meta", "s1")
	if err := os.MkdirAll(runtime, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(runtime, ".sync-initialized"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	pkg := testZip(t, "hook.json", validHook, 0644)
	var two atomic.Bool
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/registry/installed":
			hooks := []map[string]string{{"name": "one", "digest": "first"}}
			if two.Load() {
				hooks = append(hooks, map[string]string{"name": "two", "digest": "second"})
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"hooks": hooks})
		case "/api/hooks/one/download":
			_, _ = w.Write(pkg)
		default:
			http.Error(w, "unavailable", 503)
		}
	}))
	defer hub.Close()
	t.Setenv("BLADE_SERVICE_HUB_URL", hub.URL)
	client, err := hubclient.FromEnv()
	if err != nil {
		t.Fatal(err)
	}
	service := Service{Workspace: root, Hub: client}
	session := Session{ID: "s1", Owner: "alice", Directory: runtime, Check: func(context.Context) error { return nil }}
	two.Store(true)
	if _, err := service.Configs(ctx, session, "token"); err == nil {
		t.Fatal("old marker bypassed failed first refresh")
	}
	two.Store(false)
	configs, err := service.Configs(ctx, session, "token")
	if err != nil || len(configs) != 1 {
		t.Fatalf("configs: %v %v", configs, err)
	}
	g, err := readGeneration(meta)
	if err != nil || g == nil {
		t.Fatalf("generation: %+v %v", g, err)
	}
	two.Store(true)
	if _, err := service.update(ctx, session, meta, "token", "alice", g.Binding); err == nil {
		t.Fatal("second package should fail")
	}
	g2, err := readGeneration(meta)
	if err != nil || g2.Directory != g.Directory || g2.Manifest != g.Manifest {
		t.Fatalf("last good replaced: %+v %v", g2, err)
	}
	config := filepath.Join(runtime, g.Directory, "one", "hook.json")
	if err := os.WriteFile(config, []byte(`{"hooks":{}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := service.Configs(ctx, session, "token"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("tamper accepted: %v", err)
	}
}

func TestResourceLockSharesPythonFlock(t *testing.T) {
	python, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 unavailable")
	}
	root := testRoot(t)
	path := filepath.Join(root, ".resource-locks", "s1.lock")
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, python, "-c", `import fcntl, sys
with open(sys.argv[1], "a") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    print("locked", flush=True)
    sys.stdin.read()
`, path)
	input, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	output, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = input.Close(); _ = cmd.Wait() }()
	if line, err := bufio.NewReader(output).ReadString('\n'); err != nil || line != "locked\n" {
		t.Fatalf("Python could not lock: %q %v", line, err)
	}
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	wait, stop := context.WithTimeout(ctx, 75*time.Millisecond)
	defer stop()
	if guard, err := lock(wait, root, "s1"); !errors.Is(err, context.DeadlineExceeded) {
		if guard != nil {
			guard.Close()
		}
		t.Fatalf("Go entered Python deletion lock: %v", err)
	}
	_ = input.Close()
	guard, err := lock(ctx, root, "s1")
	if err != nil {
		t.Fatal(err)
	}
	defer guard.Close()
	after, err := guard.Stat()
	if err != nil || !os.SameFile(before, after) {
		t.Fatalf("lock inode changed: %v", err)
	}
}

func TestOfflineManualWinsAndEmptyHubPublishesWithoutRuntimeWrite(t *testing.T) {
	root := testRoot(t)
	meta := filepath.Join(root, ".resource-meta", "s1")
	runtime := filepath.Join(root, "runtime")
	session := Session{ID: "s1", Owner: "alice", Directory: runtime, Check: func(context.Context) error { return nil }}
	service := Service{Workspace: root}
	if configs, err := service.Configs(t.Context(), session, "token"); err != nil || len(configs) != 0 {
		t.Fatalf("offline: %v, %v", configs, err)
	}
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"hooks":[]}`))
	}))
	defer hub.Close()
	t.Setenv("BLADE_SERVICE_HUB_URL", hub.URL)
	var err error
	service.Hub, err = hubclient.FromEnv()
	if err != nil {
		t.Fatal(err)
	}
	if configs, err := service.Configs(t.Context(), session, ""); err != nil || len(configs) != 0 {
		t.Fatalf("no credential: %v, %v", configs, err)
	}
	if _, err := os.Stat(meta); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("no credentials wrote metadata: %v", err)
	}
	if configs, err := service.Configs(t.Context(), session, "token"); err != nil || len(configs) != 0 {
		t.Fatalf("empty account: %v, %v", configs, err)
	}
	current, err := readGeneration(meta)
	if err != nil || current == nil || len(current.Hooks) != 0 {
		t.Fatalf("missing trusted empty generation: %+v %v", current, err)
	}
	if _, err := os.Stat(runtime); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("empty account wrote runtime files: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(meta, "hooks"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(runtime, "hooks", "guard"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(runtime, "hooks", "guard", "hook.json"), []byte(validHook), 0600); err != nil {
		t.Fatal(err)
	}
	record, _ := json.Marshal(map[string]string{"source": "manual", "sha256": digest([]byte(validHook))})
	if err := os.WriteFile(filepath.Join(meta, "hooks", "guard.json"), record, 0600); err != nil {
		t.Fatal(err)
	}
	manual, err := readManual(meta, runtime)
	if err != nil || len(manual) != 1 {
		t.Fatalf("manual was not discovered: %v %v", manual, err)
	}
	current.Hooks["guard"] = "overridden"
	configs, err := discover(runtime, current, manual)
	if err != nil || len(configs) != 1 || string(configs[0]) != validHook {
		t.Fatalf("manual did not win: %v %v", configs, err)
	}
}

func TestPublicationRechecksSessionAfterDeleteLock(t *testing.T) {
	root := testRoot(t)
	discovered := make(chan struct{}, 2)
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		discovered <- struct{}{}
		_, _ = w.Write([]byte(`{"hooks":[]}`))
	}))
	defer hub.Close()
	t.Setenv("BLADE_SERVICE_HUB_URL", hub.URL)
	client, err := hubclient.FromEnv()
	if err != nil {
		t.Fatal(err)
	}
	service := Service{Workspace: root, Hub: client}
	var live atomic.Bool
	live.Store(true)
	session := Session{ID: "s1", Owner: "alice", Directory: filepath.Join(root, "runtime"), Check: func(context.Context) error {
		if !live.Load() {
			return ErrSessionGone
		}
		return nil
	}}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	held, err := lock(ctx, root, session.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	result := make(chan error, 1)
	go func() { _, err := service.Configs(ctx, session, "token"); result <- err }()
	select {
	case <-discovered:
	case <-ctx.Done():
		t.Fatal("preparation did not reach Hub")
	}
	live.Store(false)
	if err := held.Close(); err != nil {
		t.Fatal(err)
	}
	if err := <-result; !errors.Is(err, ErrSessionGone) {
		t.Fatalf("published after delete: %v", err)
	}
	meta := filepath.Join(root, ".resource-meta", "s1")
	if _, err := os.Stat(meta); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("recreated deleted metadata: %v", err)
	}
	live.Store(true)
	if _, err := service.Configs(ctx, session, "token"); err != nil {
		t.Fatalf("failed to publish after lock release: %v", err)
	}
}

func TestCanceledWaiterDoesNotCancelSharedDownload(t *testing.T) {
	root := testRoot(t)
	started, release := make(chan struct{}), make(chan struct{})
	var calls atomic.Int32
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			close(started)
		}
		select {
		case <-release:
			_, _ = w.Write([]byte(`{"hooks":[]}`))
		case <-r.Context().Done():
			t.Error("canceling one session canceled the shared Hub request")
		}
	}))
	defer hub.Close()
	t.Setenv("BLADE_SERVICE_HUB_URL", hub.URL)
	client, err := hubclient.FromEnv()
	if err != nil {
		t.Fatal(err)
	}
	service := Service{Workspace: root, Hub: client}
	ctx, stop := context.WithTimeout(t.Context(), 2*time.Second)
	defer stop()
	first, cancel := context.WithCancel(ctx)
	defer cancel()
	result := make(chan error, 1)
	go func() {
		_, err := service.Configs(first, Session{ID: "one", Owner: "alice", Directory: filepath.Join(root, "one")}, "token")
		result <- err
	}()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("download did not start")
	}
	key := digest([]byte("alice\x00" + client.Identity()))
	second := service.downloads.DoChan(key, func() (any, error) { return nil, errors.New("started a second download") })
	cancel()
	if err := <-result; !errors.Is(err, context.Canceled) {
		t.Fatalf("session cancellation: %v", err)
	}
	close(release)
	select {
	case got := <-second:
		if got.Err != nil || !got.Shared || calls.Load() != 1 {
			t.Fatalf("shared download did not finish: %+v", got)
		}
	case <-ctx.Done():
		t.Fatal("shared download did not finish")
	}
}

func TestPackageAndCatalogLimits(t *testing.T) {
	root := testRoot(t)
	dir, err := directory(root, false)
	if err != nil {
		t.Fatal(err)
	}
	defer dir.Close()
	var oversized bytes.Buffer
	z := zip.NewWriter(&oversized)
	header := &zip.FileHeader{Name: "hook.json", Method: zip.Store, UncompressedSize64: unpackLimit + 1}
	if _, err := z.CreateRaw(header); err != nil {
		t.Fatal(err)
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	if err := unpack(t.Context(), oversized.Bytes(), dir); !errors.Is(err, ErrInvalid) {
		t.Fatalf("accepted more than 200 MiB: %v", err)
	}
	var many bytes.Buffer
	z = zip.NewWriter(&many)
	for i := range 501 {
		if _, err := z.Create(strconv.Itoa(i)); err != nil {
			t.Fatal(err)
		}
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	if err := unpack(t.Context(), many.Bytes(), dir); !errors.Is(err, ErrInvalid) {
		t.Fatalf("accepted more than 500 files: %v", err)
	}
	if err := os.WriteFile(filepath.Join(root, "hook.json"), make([]byte, manifestLimit+1), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := readRegular(dir, "hook.json", manifestLimit); !errors.Is(err, ErrInvalid) {
		t.Fatalf("accepted oversized manifest: %v", err)
	}

	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path != "/api/registry/installed" {
			t.Error("downloaded an oversized catalog")
		}
		items := make([]map[string]string, 13)
		for i := range items {
			items[i] = map[string]string{"name": "hook-" + strconv.Itoa(i)}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"hooks": items})
	}))
	defer hub.Close()
	t.Setenv("BLADE_SERVICE_HUB_URL", hub.URL)
	client, err := hubclient.FromEnv()
	if err != nil {
		t.Fatal(err)
	}
	service := Service{Workspace: testRoot(t), Hub: client}
	if _, err := service.download(t.Context(), "token", "owner", "binding"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("accepted more than 12 resources: %v", err)
	}
}
