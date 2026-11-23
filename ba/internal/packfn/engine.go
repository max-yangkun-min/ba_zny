package packfn

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	quickjs "github.com/aperturerobotics/go-quickjs-wasi-reactor"
	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/imports/wasi_snapshot_preview1"

	"github.com/blade-hq/blade-agent/ba/internal/metrics"
)

// ErrNotReady means the engine is still compiling, or its last compilation
// failed. It is never a script failure: callers keep the work and retry later.
var ErrNotReady = errors.New("packfn: engine not ready")

// retryInterval limits how often Run restarts a failed compilation.
const retryInterval = 30 * time.Second

// Engine states reported by Status.
const (
	StateIdle      = "idle"
	StateCompiling = "compiling"
	StateReady     = "ready"
	StateFailed    = "failed"
)

// Cache outcomes reported by Status.
const (
	CacheDisabled = "disabled" // no directory configured
	CacheHit      = "hit"      // compiled code was loaded from disk
	CacheMiss     = "miss"     // compiled and written to disk
	CacheFallback = "fallback" // the directory failed; compiled in memory only
)

// EngineStatus describes the shared engine for logs and metrics.
type EngineStatus struct {
	State    string
	Cache    string
	CacheDir string
	Duration time.Duration // of the last finished compilation
	Err      error         // of the last failed compilation
}

type report struct {
	cache string
	note  error // cache problem that did not stop compilation
}

var (
	current atomic.Pointer[engine]

	mu       sync.Mutex
	cacheDir string
	status   = EngineStatus{State: StateIdle}
	attempt  chan struct{} // closed when the running compilation finishes
	failedAt time.Time

	// compile is replaced in tests to simulate slow or failing compilation.
	compile = compileEngine
)

// SetCacheDir sets the directory for persistent compiled code. It applies to
// compilations started afterwards. Empty keeps compiled code in memory only.
func SetCacheDir(dir string) {
	mu.Lock()
	defer mu.Unlock()
	cacheDir = dir
}

// Start compiles the embedded engine in the background without waiting. It does
// nothing when the engine is ready or compiling; after a failure it retries at
// most once per retryInterval.
func Start() {
	mu.Lock()
	defer mu.Unlock()
	if status.State == StateFailed && time.Since(failedAt) < retryInterval {
		return
	}
	startLocked()
}

// Warmup starts compilation if needed and waits for it. It retries a failed
// compilation immediately. Compilation continues if this caller cancels.
func Warmup(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	mu.Lock()
	done := startLocked()
	mu.Unlock()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-done:
	}
	if current.Load() != nil {
		return nil
	}
	return Status().Err
}

// Status returns a snapshot of the shared engine.
func Status() EngineStatus {
	mu.Lock()
	defer mu.Unlock()
	return status
}

func notReady() error {
	if err := Status().Err; err != nil {
		return fmt.Errorf("%w: %w", ErrNotReady, err)
	}
	return ErrNotReady
}

// startLocked returns a channel closed when the engine is ready or the started
// compilation has finished. The caller holds mu.
func startLocked() <-chan struct{} {
	if current.Load() != nil {
		done := make(chan struct{})
		close(done)
		return done
	}
	if status.State == StateCompiling {
		return attempt
	}
	done := make(chan struct{})
	attempt = done
	dir := cacheDir
	status = EngineStatus{State: StateCompiling, CacheDir: dir, Err: status.Err}
	metrics.ObservePackFnEngine(StateCompiling, "", 0)
	log.Printf("packfn engine compiling: cache_dir=%q", dir)
	go func() {
		started := time.Now()
		eng, rep, err := compile(dir)
		elapsed := time.Since(started)
		mu.Lock()
		defer mu.Unlock()
		defer close(done)
		status.Duration, status.Cache = elapsed, rep.cache
		if rep.note != nil {
			log.Printf("packfn engine cache unavailable, compiled in memory: cache_dir=%q error=%v", dir, rep.note)
		}
		if err != nil {
			status.State, status.Err, failedAt = StateFailed, err, time.Now()
			metrics.ObservePackFnEngine(StateFailed, rep.cache, elapsed)
			log.Printf("packfn engine compile failed: duration=%s cache=%s error=%v", elapsed.Round(time.Millisecond), rep.cache, err)
			return
		}
		current.Store(eng)
		status.State, status.Err = StateReady, nil
		metrics.ObservePackFnEngine(StateReady, rep.cache, elapsed)
		log.Printf("packfn engine ready: duration=%s cache=%s", elapsed.Round(time.Millisecond), rep.cache)
	}()
	return done
}

// compileEngine prefers the persistent cache and falls back to an in-memory
// compilation when the directory cannot be created, read, or written.
func compileEngine(dir string) (*engine, report, error) {
	if dir == "" {
		eng, err := build(nil)
		return eng, report{cache: CacheDisabled}, err
	}
	cache, err := wazero.NewCompilationCacheWithDir(dir)
	if err == nil {
		before := cachedFiles(dir)
		var eng *engine
		if eng, err = build(cache); err == nil {
			if err = probe(eng); err == nil {
				// Best effort: wazero does not report hits. A new entry means
				// this process wrote one; another instance sharing the
				// directory can make a hit look like a miss.
				rep := report{cache: CacheMiss}
				if before > 0 && cachedFiles(dir) == before {
					rep.cache = CacheHit
				}
				return eng, rep, nil
			}
			_ = eng.runtime.Close(context.Background())
		}
		_ = cache.Close(context.Background())
	}
	eng, buildErr := build(nil)
	return eng, report{cache: CacheFallback, note: err}, buildErr
}

// probe runs one trivial function before the engine is published. wazero's
// cache checksum covers machine code but not function offsets, so a damaged
// entry can load and then fail, or panic, on first use.
func probe(eng *engine) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("packfn: cached engine failed self-test: %v", r)
		}
	}()
	out, err := run(context.Background(), eng, `export default () => 1`, json.RawMessage(`null`),
		Limits{Timeout: 30 * time.Second, MemoryBytes: DefaultMemoryBytes})
	if err == nil && string(out) != "1" {
		err = fmt.Errorf("packfn: cached engine self-test returned %s", out)
	}
	if err != nil {
		return fmt.Errorf("packfn: cached engine failed self-test: %w", err)
	}
	return nil
}

func build(cache wazero.CompilationCache) (*engine, error) {
	ctx := context.Background()
	config := wazero.NewRuntimeConfig().WithCloseOnContextDone(true)
	if cache != nil {
		config = config.WithCompilationCache(cache)
	}
	runtime := wazero.NewRuntimeWithConfig(ctx, config)
	_, err := wasi_snapshot_preview1.Instantiate(ctx, runtime)
	var module wazero.CompiledModule
	if err == nil {
		module, err = runtime.CompileModule(ctx, quickjs.QuickJSWASM)
	}
	if err != nil {
		_ = runtime.Close(ctx)
		return nil, err
	}
	return &engine{runtime: runtime, module: module}, nil
}

// cachedFiles counts finished entries. wazero keys them by its version, the
// module, the architecture and the CPU features, and writes them atomically.
func cachedFiles(dir string) int {
	n := 0
	_ = filepath.WalkDir(dir, func(_ string, d fs.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() && !strings.HasSuffix(d.Name(), ".tmp") {
			n++
		}
		return nil
	})
	return n
}
