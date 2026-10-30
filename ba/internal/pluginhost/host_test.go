package pluginhost

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestArchiveBoundaries(t *testing.T) {
	for _, name := range []string{"../outside", "/outside", "link"} {
		t.Run(name, func(t *testing.T) {
			var b bytes.Buffer
			tw := tar.NewWriter(&b)
			kind := byte(tar.TypeReg)
			if name == "link" {
				kind = tar.TypeSymlink
			}
			_ = tw.WriteHeader(&tar.Header{Name: name, Typeflag: kind, Linkname: "/etc/passwd", Size: 0})
			_ = tw.Close()
			sum := sha256.Sum256(b.Bytes())
			if err := Unpack(&b, hex.EncodeToString(sum[:]), filepath.Join(t.TempDir(), "pkg")); err == nil {
				t.Fatal("unsafe archive accepted")
			}
		})
	}
	source := t.TempDir()
	if err := os.WriteFile(filepath.Join(source, "server"), []byte("content"), 0755); err != nil {
		t.Fatal(err)
	}
	var b bytes.Buffer
	if err := Archive(source, &b); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(b.Bytes())
	dest := filepath.Join(t.TempDir(), "pkg")
	if err := Unpack(bytes.NewReader(b.Bytes()), hex.EncodeToString(sum[:]), dest); err != nil {
		t.Fatal(err)
	}
	info, _ := os.Stat(filepath.Join(dest, "server"))
	if info.Mode().Perm() != 0555 {
		t.Fatal(info.Mode())
	}
	if err := Unpack(bytes.NewReader(b.Bytes()), "wrong", filepath.Join(t.TempDir(), "pkg")); err == nil {
		t.Fatal("checksum mismatch accepted")
	}
}
func TestUIDPersistsWithoutReuse(t *testing.T) {
	pub, _, _ := ed25519.GenerateKey(rand.Reader)
	root := t.TempDir()
	h, err := New(root, "", "token", pub)
	if err != nil {
		t.Fatal(err)
	}
	first, err := h.uid("first")
	if err != nil {
		t.Fatal(err)
	}
	h, err = New(root, "", "token", pub)
	if err != nil {
		t.Fatal(err)
	}
	same, _ := h.uid("first")
	next, _ := h.uid("second")
	if same != first || next <= first {
		t.Fatalf("uids %d %d %d", first, same, next)
	}
}
func TestSignedProxyAndDrain(t *testing.T) {
	pub, key, _ := ed25519.GenerateKey(rand.Reader)
	entered := make(chan struct{})
	release := make(chan struct{})
	var upstreamURL string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.RequestURI() != "/rpc/tool%2Fcall?key=endpoint" || r.Host != strings.TrimPrefix(upstreamURL, "http://") {
			t.Errorf("unexpected upstream target: %s %s", r.Host, r.URL.RequestURI())
		}
		if r.Header.Get("Content-Type") != "application/json" {
			t.Error("request header lost")
		}
		close(entered)
		<-release
		_, _ = io.WriteString(w, "done")
	}))
	defer upstream.Close()
	upstreamURL = upstream.URL
	h, _ := New(t.TempDir(), "", "token", pub)
	d := Desired{Key: Key("org", "demo"), Plugin: "demo", Servers: map[string]sessionmcp.ServerDefinition{"tools": {URL: upstream.URL}}}
	i := &instance{endpoints: map[string]string{"tools": upstream.URL + "/rpc/tool%2Fcall?key=endpoint"}, desired: d, status: Status{State: "ready", Generation: "generation"}, verifiers: map[string]*sessionmcp.Verifier{"tools": {Key: pub, Plugin: "demo", Server: "tools", Generation: "generation"}}}
	h.instances[d.Key] = i
	request := httptest.NewRequest("POST", "http://host/mcp/"+d.Key+"/tools?ignored=public", bytes.NewReader([]byte(`{"method":"tools/call"}`)))
	request.Header.Set("Content-Type", "application/json")
	a := sessionmcp.Admission{Plugin: "demo", Server: "tools", Generation: "generation"}
	if err := sessionmcp.SignRequest(request, key, sessionmcp.Identity{UserID: "u", SessionID: "s"}, a, time.Now()); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() { h.ServeHTTP(httptest.NewRecorder(), request); close(done) }()
	<-entered
	h.mu.Lock()
	i.status.State = "updating"
	h.mu.Unlock()
	rejected := httptest.NewRecorder()
	h.ServeHTTP(rejected, request.Clone(context.Background()))
	if rejected.Code != 503 {
		t.Fatal(rejected.Code)
	}
	drained := make(chan struct{})
	go func() { h.stop(i); close(drained) }()
	select {
	case <-drained:
		t.Fatal("did not drain in-flight invocation")
	default:
	}
	close(release)
	<-done
	select {
	case <-drained:
	case <-time.After(time.Second):
		t.Fatal("drain did not finish")
	}
	i.status.State = "ready"
	replay := httptest.NewRecorder()
	h.ServeHTTP(replay, request.Clone(context.Background()))
	if replay.Code != 403 {
		t.Fatal("replay accepted", replay.Code)
	}
}

func TestSyncPrunesOnlyUnreferencedPackagesAfterUpdatesAndRemoval(t *testing.T) {
	pub, _, _ := ed25519.GenerateKey(rand.Reader)
	var response atomic.Value
	response.Store([]Desired{})
	var offline atomic.Bool
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if offline.Load() {
			w.WriteHeader(503)
			return
		}
		_ = json.NewEncoder(w).Encode(response.Load().([]Desired))
	}))
	defer gateway.Close()
	h, err := New(t.TempDir(), gateway.URL, "token", pub)
	if err != nil {
		t.Fatal(err)
	}
	shared, stale, failed := strings.Repeat("a", 64), strings.Repeat("b", 64), strings.Repeat("c", 64)
	for _, hash := range []string{shared, stale, failed} {
		path := filepath.Join(h.Root, "packages", hash)
		if err := os.MkdirAll(path, 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(path, "read-only"), []byte("package"), 0444); err != nil {
			t.Fatal(err)
		}
	}
	private := filepath.Join(h.Root, "data", "keep")
	if err := os.MkdirAll(private, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(private, "settings"), []byte("private"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := h.uid("first"); err != nil {
		t.Fatal(err)
	}
	uids, err := os.ReadFile(filepath.Join(h.Root, "uids.json"))
	if err != nil {
		t.Fatal(err)
	}
	one := Desired{Key: Key("one", "demo"), Plugin: "demo", ArchiveSHA: shared, Reason: "unavailable in test"}
	two := one
	two.Key = Key("two", "demo")
	response.Store([]Desired{one, two})
	offline.Store(true)
	h.Sync(context.Background())
	if _, err := os.Stat(filepath.Join(h.Root, "packages", stale)); err != nil {
		t.Fatal("gateway failure discarded cache", err)
	}
	offline.Store(false)
	h.Sync(context.Background())
	if _, err := os.Stat(filepath.Join(h.Root, "packages", shared)); err != nil {
		t.Fatal("shared desired package deleted", err)
	}
	if _, err := os.Stat(filepath.Join(h.Root, "packages", stale)); !os.IsNotExist(err) {
		t.Fatal("unused package retained", err)
	}
	// The other organization still uses shared; a failed new generation keeps its own package.
	if err := os.MkdirAll(filepath.Join(h.Root, "packages", failed), 0755); err != nil {
		t.Fatal(err)
	}
	one.ArchiveSHA = failed
	response.Store([]Desired{one, two})
	h.Sync(context.Background())
	for _, hash := range []string{shared, failed} {
		if _, err := os.Stat(filepath.Join(h.Root, "packages", hash)); err != nil {
			t.Fatal("referenced package deleted", hash, err)
		}
	}
	response.Store([]Desired{one})
	h.Sync(context.Background())
	if _, err := os.Stat(filepath.Join(h.Root, "packages", shared)); !os.IsNotExist(err) {
		t.Fatal("uninstalled package retained", err)
	}
	response.Store([]Desired{})
	h.Sync(context.Background())
	if _, err := os.Stat(filepath.Join(h.Root, "packages", failed)); !os.IsNotExist(err) {
		t.Fatal("last package retained", err)
	}
	if content, err := os.ReadFile(filepath.Join(private, "settings")); err != nil || string(content) != "private" {
		t.Fatal("private data changed", err)
	}
	if content, err := os.ReadFile(filepath.Join(h.Root, "uids.json")); err != nil || !bytes.Equal(content, uids) {
		t.Fatal("UID mapping changed", err)
	}
}

func TestSyncWaitsForRetiredProcessBeforeRemovingPackage(t *testing.T) {
	pub, _, _ := ed25519.GenerateKey(rand.Reader)
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, "[]") }))
	defer gateway.Close()
	h, err := New(t.TempDir(), gateway.URL, "token", pub)
	if err != nil {
		t.Fatal(err)
	}
	archive := strings.Repeat("d", 64)
	path := filepath.Join(h.Root, "packages", archive)
	if err := os.MkdirAll(path, 0755); err != nil {
		t.Fatal(err)
	}
	exited := make(chan struct{})
	i := &instance{desired: Desired{Key: Key("org", "demo"), Plugin: "demo", ArchiveSHA: archive}, exits: []chan struct{}{exited}, status: Status{State: "ready"}}
	h.instances[i.desired.Key] = i
	done := make(chan struct{})
	go func() { h.Sync(context.Background()); close(done) }()
	ticker := time.NewTicker(time.Millisecond)
	defer ticker.Stop()
	deadline := time.NewTimer(2 * time.Second)
	defer deadline.Stop()
	for {
		h.mu.Lock()
		stopping := i.status.State == "updating"
		h.mu.Unlock()
		if stopping {
			break
		}
		select {
		case <-ticker.C:
		case <-deadline.C:
			close(exited)
			<-done
			t.Fatal("old generation did not start stopping")
		}
	}
	_, before := os.Stat(path)
	select {
	case <-done:
		t.Fatal("Sync completed before process exit")
	default:
	}
	close(exited)
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Sync did not finish after process exit")
	}
	if before != nil {
		t.Fatal("package deleted before process exit", before)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("retired package retained", err)
	}
}

func TestCrashCountsRecoveryAttemptsOnce(t *testing.T) {
	pub, _, _ := ed25519.GenerateKey(rand.Reader)
	h, err := New(t.TempDir(), "", "token", pub)
	if err != nil {
		t.Fatal(err)
	}
	exited := make(chan struct{})
	close(exited)
	i := &instance{desired: Desired{Key: "one", Reason: "组织内插件版本不一致，请先统一版本"}, status: Status{State: "ready"}, exits: []chan struct{}{exited}}
	h.instances["one"] = i
	h.recover(context.Background())
	if i.status.State != "failed" || i.status.Restarts != 0 {
		t.Fatal("crash counted as a recovery attempt", i.status)
	}
	for attempt := 1; attempt <= 2; attempt++ {
		i.next = time.Now().Add(-time.Second)
		h.recover(context.Background())
		if i.status.Restarts != attempt || i.status.State != "failed" {
			t.Fatal("recovery attempt counted incorrectly", i.status)
		}
	}
}
