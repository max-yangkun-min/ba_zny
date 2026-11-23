# Small pack functions

`packfn` implements [design §7](../../../docs/specs/261105-baibian-ba/design.md#7-小函数执行器-packfn).
It has no event, session, database, Python, or runner dependency. Event routing
and its business output validation belong to the caller (task 5).

```go
// At service startup: compile in the background, reusing compiled code on disk.
packfn.SetCacheDir(filepath.Join(workspace, ".packfn-cache"))
packfn.Start()

output, err := packfn.Run(ctx, `
export default function(input) {
    return {match: true, tag: "case:" + input.event.payload.case_no};
}`, json.RawMessage(`{"event":{"type":"mail","payload":{"case_no":"1234"}}}`), packfn.Limits{})
```

The default export must synchronously return a JSON-serializable value. Input
must be valid JSON, including for no-input calls (`null`); `undefined`, promises,
top-level await, circular values, and BigInt output return errors. Imported host
modules are unavailable. Each call creates and discards its entire WASM instance,
including after failure; globals never survive into another call.

Zero limit fields mean 100ms and 32 MiB. Parent cancellation/deadlines take
precedence. Errors from cancellation support
`errors.Is(err, context.Canceled/DeadlineExceeded)`; memory failures support
`errors.Is(err, packfn.ErrMemoryLimit)`. There is no alternate engine or retry.
This is a cancellation deadline, not a hard real-time wall-clock guarantee:
timer scheduling and WASM interruption/cleanup can return slightly after it.

MemoryBytes bounds the **whole WASM linear memory**, including engine overhead,
stack, JS heap, ArrayBuffers, source, and serialized output. It is rounded down
to 64 KiB pages, must accommodate the embedded module's minimum, and cannot exceed
WASM32's 4 GiB. Shared native compiled code and Go allocations are outside this
per-call budget. The wazero allocator refuses growth above the cap, including
allocations not counted by QuickJS's WASI heap accounting. Even a caught allocation
failure makes the invocation fail. The instance is always closed, with no guest
destructors after interruption.

Only the QuickJS core runtime/context is initialized. `qjs_init_argv`, the module
loader, std/os modules, helpers, and Go callbacks are never installed. WASI uses
empty defaults: no mounts, environment, inherited streams, real clocks, or sockets.

## Engine startup and compile cache (#4700)

Compiling the embedded engine to machine code took long enough under CPU
pressure that a blocking warmup kept the gateway from listening before the
startup script gave up, and the container restarted into the same compile
(#4700). So compilation never blocks startup or a call:

- `Start` compiles in the background and returns at once. `Warmup` waits and is
  meant for tests and tools.
- `Run` never waits for compilation. Before the engine is ready it returns
  `ErrNotReady` (wrapping the last compile error, if any) and restarts a failed
  compile at most every 30 seconds. `ErrNotReady` is not a script failure: the
  caller must keep the work and retry. Pack event planning rolls back and leaves
  the event pending for the next scan, so nothing is skipped, marked failed,
  delivered twice, or charged. The 100ms budget therefore covers only the script.
- `SetCacheDir` enables wazero's file cache. Entries are keyed by wazero version,
  module, OS/architecture and CPU features, so stale or foreign entries are
  ignored or replaced, and writes are atomic. If the directory cannot be created,
  read, or written, compilation falls back to memory only (`cache=fallback`)
  and the gateway keeps serving. The wazero v1.12 checksum covers machine code
  but not function offsets, so a cached engine must pass a one-call self-test
  before it is published; a failure also falls back to memory. A damaged entry
  can leave one unreleased code mapping per process (a wazero limitation).
- `Status` and the `blade_agent_go_packfn_engine_*` metrics report the state,
  the last compile duration, the cache outcome (`hit`/`miss`/`fallback`/
  `disabled`) and the last error; each change is also logged. wazero does not
  report hits, so `hit` means no new entry was written; instances sharing the
  directory can make a hit look like a miss.

## Dependency choice (2026-11-06)

| Candidate | License / embedded WASM | Assessment |
| --- | --- | --- |
| [fastschema/qjs](https://github.com/fastschema/qjs/tree/461716f) | MIT; 1,038,767 bytes | Pure Go, prebuilt embedded engine; latest source commit inspected 2025-10-28. High-level constructor mounts the current directory by default, installs a proxy and real clock/sleep helpers, and does not expose a WASM memory cap. |
| [Gaurav-Gosain/quickjs](https://github.com/Gaurav-Gosain/quickjs/tree/65b9e11) | MIT; 1,000,254 bytes | Pure Go and embedded engine; latest source commit inspected 2025-12-29. Bridge does not enable `WithCloseOnContextDone` or expose WASM memory configuration. Its module also includes REPL UI dependencies. |
| [aperturerobotics/go-quickjs-wasi-reactor](https://github.com/aperturerobotics/go-quickjs-wasi-reactor/tree/2730c79cc47e) | MIT (including QuickJS-NG); 1,368,925 bytes | **Selected root embedding package**, pinned pseudo-version; source updated 2026-10-26. Exposes core C API and a source build script with pinned QuickJS-NG v0.17.0 / wasi-sdk 29. No Go dependencies in the root module. |

Use the selected root package with [wazero v1.12.0](https://github.com/tetratelabs/wazero/tree/v1.12.0)
(Apache-2.0). A small private C API adapter lets this package omit std/os setup
and retain control over cancellation, compilation reuse, and the complete memory
budget. The selected project's higher-level CLI-oriented binding initializes
standard modules and is intentionally not used. The MIT and Apache-2.0 notices
are retained in `THIRD_PARTY_NOTICES.md`.

Both modules contain everything required in the Go module cache. Build and
execution require no C compiler, WASI SDK, external JS binary, downloaded WASM,
or runtime network access. The filesystem compilation cache is optional. Rebuilding the upstream
WASM itself uses its separate source build script; ordinary BA builds embed the
checked, pinned module artifact.

## Verification

From the repository root, with Go 1.26:

```sh
go test ./ba/internal/packfn -count=1
go test -race ./ba/internal/packfn -count=1
go vet ./ba/internal/packfn
CGO_ENABLED=0 GOPROXY=off GOSUMDB=off go test ./ba/internal/packfn -count=1
CGO_ENABLED=0 GOPROXY=off GOSUMDB=off go test ./ba/internal/packfn -run '^$' -bench BenchmarkRun -benchtime=1000x -count=3 -benchmem
```

The benchmark includes fresh instantiation, source parsing, invocation, JSON
conversion, and instance disposal after warmup; it reports and checks P95 <20ms.
Record machine-specific measurements in issue #4326. Event delivery and real BA
E2E acceptance are outside this package's scope.
