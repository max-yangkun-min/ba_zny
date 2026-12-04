package execution

import (
	"context"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/filestore"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

// liteFixture serves one user root over the real handler, so these tests cover
// the environment and the wire contract together.
func liteFixture(t *testing.T) Environment {
	t.Helper()
	root := t.TempDir()
	handler := &filestore.Handler{
		Token: "token",
		Root:  func(string) (string, error) { return root, nil },
	}
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	client, err := filestore.New(server.URL, "u1", "token")
	if err != nil {
		t.Fatal(err)
	}
	environment, err := NewLite(client)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { environment.Close() })
	return environment
}

func TestLiteExecuteIsExplicitlyUnsupported(t *testing.T) {
	environment := liteFixture(t)
	_, err := environment.Execute(context.Background(), Command{Text: "ls"}, nil)
	if !errors.Is(err, ErrCommandUnsupported) {
		t.Fatalf("Execute = %v, want ErrCommandUnsupported", err)
	}
	// The error must be distinguishable from an outage: retrying will not help.
	if errors.Is(err, ErrDisconnected) || errors.Is(err, ErrResultUnknown) {
		t.Fatalf("unsupported command reported as a transport failure: %v", err)
	}
}

func TestLiteEnsureRunningDoesNothing(t *testing.T) {
	environment := liteFixture(t)
	if err := environment.EnsureRunning(context.Background()); err != nil {
		t.Fatalf("EnsureRunning = %v, want nil", err)
	}
}

func TestLiteWriteThenRead(t *testing.T) {
	environment := liteFixture(t)
	ctx := context.Background()
	if err := environment.WriteFile(ctx, "/reports/q3.txt", []byte("done")); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	data, err := environment.ReadFile(ctx, "/reports/q3.txt", 1024)
	if err != nil || string(data) != "done" {
		t.Fatalf("ReadFile = %q, %v", data, err)
	}
	info, err := environment.Stat(ctx, "/reports/q3.txt")
	if err != nil || !info.Exists || info.Size != 4 {
		t.Fatalf("Stat = %+v, %v", info, err)
	}
}

func TestLiteMissingFileKeepsItsClass(t *testing.T) {
	environment := liteFixture(t)
	_, err := environment.ReadFile(context.Background(), "/absent.txt", 1024)
	if filestore.CodeOf(err) != filestore.CodeNotFound {
		t.Fatalf("missing read = %v, want not_found", err)
	}
}

func TestLiteRefusesTraversal(t *testing.T) {
	environment := liteFixture(t)
	if _, err := environment.ReadFile(context.Background(), "../../etc/passwd", 1024); filestore.CodeOf(err) != filestore.CodeForbidden {
		t.Fatalf("traversal = %v, want forbidden", err)
	}
}

func TestLiteReadTextUsesSharedPageFormat(t *testing.T) {
	environment := liteFixture(t)
	ctx := context.Background()
	body := "alpha\nbravo\ncharlie\n"
	if err := environment.WriteFile(ctx, "/lines.txt", []byte(body)); err != nil {
		t.Fatal(err)
	}
	page, err := environment.ReadText(ctx, "/lines.txt", 1, 2)
	if err != nil {
		t.Fatalf("ReadText: %v", err)
	}
	if page.TotalLines < 3 {
		t.Fatalf("TotalLines = %d, want at least 3", page.TotalLines)
	}
	// The shared formatter numbers lines; a hand-rolled page would drop it.
	if !strings.Contains(page.Content, "bravo") || strings.Contains(page.Content, "alpha") {
		t.Fatalf("page = %q", page.Content)
	}
	if page.Checksum == "" {
		t.Fatal("page has no checksum")
	}
}

func TestLiteStreamingIsRefused(t *testing.T) {
	environment := liteFixture(t)
	if _, err := environment.ReadFileStream(context.Background(), "/a.txt"); err == nil {
		t.Fatal("ReadFileStream succeeded, want an explicit refusal")
	}
}

func TestLiteListReturnsDirectoryMembers(t *testing.T) {
	environment := liteFixture(t)
	ctx := context.Background()
	if err := environment.WriteFile(ctx, "/dir/b.txt", []byte("x")); err != nil {
		t.Fatal(err)
	}
	if err := environment.WriteFile(ctx, "/dir/a.txt", []byte("x")); err != nil {
		t.Fatal(err)
	}
	entries, err := environment.List(ctx, "/dir")
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 || entries[0].Name != "a.txt" {
		t.Fatalf("entries = %+v", entries)
	}
}

func TestOpenRoutesBySpec(t *testing.T) {
	t.Setenv("BLADE_FILE_SERVICE_URL", "")
	if _, err := Open(liteSpec(), nil); err == nil {
		t.Fatal("Open succeeded without a file service URL")
	}
	t.Setenv("BLADE_FILE_SERVICE_URL", "http://filestore.invalid:18200")
	environment, err := Open(liteSpec(), nil)
	if err != nil {
		t.Fatalf("Open with URL: %v", err)
	}
	if _, ok := environment.(*liteEnvironment); !ok {
		t.Fatalf("Open returned %T, want a lite environment", environment)
	}
}

func TestOpenRejectsBothSpecs(t *testing.T) {
	spec := liteSpec()
	sandbox := serverapiSandboxSpec()
	spec.SandboxServiceSpec = &sandbox
	if _, err := Open(spec, nil); err == nil {
		t.Fatal("Open accepted a spec naming both environments")
	}
}

func TestOpenRejectsNoSpec(t *testing.T) {
	if _, err := Open(serverapiRunSpec(), nil); err == nil {
		t.Fatal("Open accepted a spec naming neither environment")
	}
}

func liteSpec() serverapi.RunSpec {
	return serverapi.RunSpec{
		SessionID:       "s1",
		UserID:          "u1",
		FileServiceSpec: &serverapi.FileServiceSpec{UserID: "u1", Root: "/"},
	}
}

func serverapiSandboxSpec() serverapi.SandboxServiceSpec {
	return serverapi.SandboxServiceSpec{UserID: "u1"}
}

func serverapiRunSpec() serverapi.RunSpec {
	return serverapi.RunSpec{SessionID: "s1", UserID: "u1"}
}
