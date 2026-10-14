package execution

import (
	"context"
	"io"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

// Run with BSS_LIVE_TEST=1 and the standard runner BSS environment to exercise
// the Go runner adapter against a real sandbox service.
func TestSandboxServiceLive(t *testing.T) {
	if os.Getenv("BSS_LIVE_TEST") != "1" {
		t.Skip("set BSS_LIVE_TEST=1 to call a live sandbox service")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	env := newSandboxServiceEnvironment(serverapi.SandboxServiceSpec{
		UserID: os.Getenv("BSS_LIVE_USER_ID"), SandboxType: "default",
	})
	defer env.Close()
	if err := env.EnsureRunning(ctx); err != nil {
		t.Fatal(err)
	}
	name := "/tmp/blade-bss-runner-smoke.txt"
	defer func() {
		_, _ = env.Execute(context.Background(), Command{Text: "rm -f " + shellQuote(name), CWD: "/root", Timeout: 10 * time.Second}, nil)
	}()
	want := []byte("runner-to-bss-ok\n")
	if err := env.WriteFile(ctx, name, want); err != nil {
		t.Fatal(err)
	}
	got, err := env.ReadFile(ctx, name, 1024)
	if err != nil || string(got) != string(want) {
		t.Fatalf("read file = %q, err=%v", got, err)
	}
	info, err := env.Stat(ctx, name)
	if err != nil || !info.Exists || info.Size != int64(len(want)) {
		t.Fatalf("stat = %+v, err=%v", info, err)
	}
	entries, err := env.List(ctx, "/tmp")
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, entry := range entries {
		if entry.Name == strings.TrimPrefix(name, "/tmp/") {
			found = true
		}
	}
	if !found {
		t.Fatal("BSS List did not return the written file")
	}
	page, err := env.ReadText(ctx, name, 0, 10)
	if err != nil || !strings.Contains(page.Content, "runner-to-bss-ok") {
		t.Fatalf("read text = %+v, err=%v", page, err)
	}
	stream, err := env.ReadFileStream(ctx, name)
	if err != nil {
		t.Fatal(err)
	}
	streamData, err := io.ReadAll(stream)
	closeErr := stream.Close()
	if err != nil || closeErr != nil || string(streamData) != string(want) || stream.Size != int64(len(want)) || stream.SHA256 == "" {
		t.Fatalf("file stream data=%q size=%d sha=%q err=%v close=%v", streamData, stream.Size, stream.SHA256, err, closeErr)
	}
	result, err := env.Execute(ctx, Command{Text: "cat " + shellQuote(name), CWD: "/root", Timeout: 15 * time.Second}, nil)
	if err != nil || result.ExitCode == nil || *result.ExitCode != 0 || result.Output != string(want) {
		t.Fatalf("execute = %+v, err=%v", result, err)
	}
}
