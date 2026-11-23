package packfn

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// swapEngine runs a test against an empty engine whose compilations block on
// the returned channel, then restores the shared engine. Cleanup unblocks and
// waits for a pending fake compilation so it cannot touch later tests.
func swapEngine(t *testing.T) (release chan error, compiles *int) {
	t.Helper()
	warm(t)
	saved := current.Load()
	release, compiles = make(chan error), new(int)
	stop := make(chan struct{})
	mu.Lock()
	savedStatus := status
	current.Store(nil)
	status = EngineStatus{State: StateIdle}
	compile = func(string) (*engine, report, error) {
		*compiles++
		select {
		case err := <-release:
			if err != nil {
				return nil, report{cache: CacheDisabled}, err
			}
		case <-stop:
		}
		return saved, report{cache: CacheDisabled}, nil
	}
	mu.Unlock()
	t.Cleanup(func() {
		close(stop)
		mu.Lock()
		pending := attempt
		mu.Unlock()
		if pending != nil {
			<-pending
		}
		mu.Lock()
		defer mu.Unlock()
		compile, status, failedAt = compileEngine, savedStatus, time.Time{}
		current.Store(saved)
	})
	return release, compiles
}

func TestRunDoesNotWaitForCompilation(t *testing.T) {
	release, compiles := swapEngine(t)

	// The compilation stays blocked until release, so getting an answer at
	// all shows that Run did not wait for it.
	_, err := Run(context.Background(), `export default () => 1`, json.RawMessage(`null`), Limits{Timeout: time.Minute})
	if !errors.Is(err, ErrNotReady) || errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("run while compiling: %v", err)
	}
	if s := Status(); s.State != StateCompiling {
		t.Fatalf("status while compiling: %+v", s)
	}
	Start() // a running compilation is shared
	release <- errors.New("out of memory")
	waitState(t, StateFailed)
	_, err = Run(context.Background(), `export default () => 1`, json.RawMessage(`null`), Limits{})
	if !errors.Is(err, ErrNotReady) || Status().Err == nil || err.Error() != "packfn: engine not ready: out of memory" {
		t.Fatalf("run after failure: %v", err)
	}
	if Status().State != StateFailed {
		t.Fatal("failed compilation retried before the retry interval")
	}

	done := make(chan error)
	go func() { done <- Warmup(context.Background()) }()
	release <- nil
	if err = <-done; err != nil {
		t.Fatal(err)
	}
	if s := Status(); s.State != StateReady || s.Err != nil || *compiles != 2 {
		t.Fatalf("status after retry: %+v compiles=%d", s, *compiles)
	}
	got, err := Run(context.Background(), `export default () => 1`, json.RawMessage(`null`), Limits{})
	if err != nil || string(got) != "1" {
		t.Fatalf("run after ready: %s %v", got, err)
	}
}

func TestFailedCompilationRetriesAfterInterval(t *testing.T) {
	release, _ := swapEngine(t)
	go func() { release <- errors.New("broken") }()
	Start()
	waitState(t, StateFailed)
	mu.Lock()
	failedAt = time.Now().Add(-retryInterval)
	mu.Unlock()
	_, err := Run(context.Background(), `export default () => 1`, json.RawMessage(`null`), Limits{})
	if !errors.Is(err, ErrNotReady) {
		t.Fatalf("run before retry finished: %v", err)
	}
	release <- nil
	waitState(t, StateReady)
}

func TestCompileUsesDiskCache(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "cache")
	first, rep, err := compileEngine(dir)
	if err != nil || rep.cache != CacheMiss || rep.note != nil {
		t.Fatalf("cold compile: %+v %v", rep, err)
	}
	defer first.runtime.Close(context.Background())
	if cachedFiles(dir) == 0 {
		t.Fatal("no compiled code written")
	}
	second, rep, err := compileEngine(dir)
	if err != nil || rep.cache != CacheHit {
		t.Fatalf("warm compile: %+v %v", rep, err)
	}
	defer second.runtime.Close(context.Background())
}

func TestCompileFallsBackWhenCacheUnusable(t *testing.T) {
	blocked := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(blocked, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	eng, rep, err := compileEngine(blocked)
	if err != nil || rep.cache != CacheFallback || rep.note == nil {
		t.Fatalf("unusable cache: %+v %v", rep, err)
	}
	eng.runtime.Close(context.Background())

	// A corrupted entry fails the cached compile; the engine must still start.
	dir := t.TempDir()
	eng, _, err = compileEngine(dir)
	if err != nil {
		t.Fatal(err)
	}
	eng.runtime.Close(context.Background())
	_ = filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() {
			_ = os.WriteFile(path, []byte("broken"), 0o600)
		}
		return nil
	})
	eng, rep, err = compileEngine(dir)
	if err != nil || rep.cache != CacheFallback {
		t.Fatalf("corrupted cache: %+v %v", rep, err)
	}
	eng.runtime.Close(context.Background())
}

func TestCompileRejectsDamagedFunctionOffsets(t *testing.T) {
	dir := t.TempDir()
	eng, _, err := compileEngine(dir)
	if err != nil {
		t.Fatal(err)
	}
	eng.runtime.Close(context.Background())
	damaged := 0
	_ = filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
		if err != nil || !d.Type().IsRegular() {
			return nil
		}
		data, readErr := os.ReadFile(path)
		if readErr != nil || len(data) < 7 {
			return nil
		}
		// magic(6) + version length(1) + version + function count(4), then
		// 8-byte offsets that the machine code checksum does not cover.
		offsets := 6 + 1 + int(data[6]) + 4
		for i := offsets; i < offsets+8*16 && i < len(data); i++ {
			data[i] = 0xff
		}
		if os.WriteFile(path, data, 0o600) == nil {
			damaged++
		}
		return nil
	})
	if damaged == 0 {
		t.Fatal("no cache entry to damage")
	}
	eng, rep, err := compileEngine(dir)
	if err != nil || rep.cache != CacheFallback || rep.note == nil {
		t.Fatalf("damaged offsets: %+v %v", rep, err)
	}
	defer eng.runtime.Close(context.Background())
	if _, err = run(context.Background(), eng, `export default () => 2`, json.RawMessage(`null`), Limits{Timeout: time.Second, MemoryBytes: DefaultMemoryBytes}); err != nil {
		t.Fatalf("fallback engine: %v", err)
	}
	t.Logf("self-test: %v", rep.note)
}

func waitState(t *testing.T, state string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for Status().State != state {
		if time.Now().After(deadline) {
			t.Fatalf("state %+v, want %s", Status(), state)
		}
		time.Sleep(time.Millisecond)
	}
}
