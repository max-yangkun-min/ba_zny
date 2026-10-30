package pluginhost

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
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
