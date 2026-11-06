package packfn

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func warm(t testing.TB) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if err := Warmup(ctx); err != nil {
		t.Fatal(err)
	}
}

func TestWarmupConcurrent(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := Warmup(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled warmup: %v", err)
	}
	var wg sync.WaitGroup
	for range 12 {
		wg.Go(func() { warm(t) })
	}
	wg.Wait()
	assertHealthy(t)
}

func TestRunJSON(t *testing.T) {
	warm(t)
	for _, tc := range []struct{ name, src, input, want string }{
		{"event", `export default function(input) { return {match: input.event.type === "mail", tag: "case:" + input.event.payload.case_no, message: "法院传票"} }`, `{"event":{"type":"mail","payload":{"case_no":"1234"}}}`, `{"match":true,"tag":"case:1234","message":"法院传票"}`},
		{"arrow", `export default input => input`, `[1,"中",null,true]`, `[1,"中",null,true]`},
		{"string", `export default input => input`, `"a\u0000b"`, `"a\u0000b"`},
		{"null", `export default () => null`, `null`, `null`},
		{"primitive", `export default input => input + 1`, `2`, `3`},
		{"proto-key", `export default input => Object.keys(input)`, `{"__proto__":{"x":1}}`, `["__proto__"]`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := Run(context.Background(), tc.src, json.RawMessage(tc.input), Limits{})
			if err != nil {
				t.Fatal(err)
			}
			if string(got) != tc.want {
				t.Fatalf("got %s, want %s", got, tc.want)
			}
		})
	}
}

func TestRunErrors(t *testing.T) {
	warm(t)
	for _, tc := range []struct{ name, src, contains string }{
		{"syntax", `export default function( {`, "SyntaxError"},
		{"throw", `export default () => { throw new Error("broken"); }`, "broken"},
		{"top-level-throw", `throw new Error("module failed"); export default () => 1;`, "module failed"},
		{"undefined", `export default () => undefined`, "not JSON"},
		{"bigint", `export default () => 1n`, "BigInt"},
		{"cycle", `export default () => { const a = {}; a.a = a; return a; }`, "circular"},
		{"async", `export default async () => 1`, "synchronous"},
		{"await", `await new Promise(() => {}); export default () => 1`, "asynchronous"},
		{"missing-export", `export const a = 1`, "default"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := Run(context.Background(), tc.src, json.RawMessage(`null`), Limits{})
			if err == nil || !strings.Contains(err.Error(), tc.contains) {
				t.Fatalf("got %v; want %s", err, tc.contains)
			}
			assertHealthy(t)
		})
	}
	if _, err := Run(context.Background(), `export default x => x`, json.RawMessage(`bad`), Limits{}); err == nil {
		t.Fatal("accepted invalid JSON")
	}
}

func assertHealthy(t testing.TB) {
	t.Helper()
	got, err := Run(context.Background(), `export default () => ({healthy: true})`, json.RawMessage(`null`), Limits{})
	if err != nil || string(got) != `{"healthy":true}` {
		t.Fatalf("recovery failed: %s, %v", got, err)
	}
}

func TestTimeoutAndRecovery(t *testing.T) {
	warm(t)
	start := time.Now()
	_, err := Run(context.Background(), `export default () => { while(true) {} }`, json.RawMessage(`null`), Limits{})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("default timeout: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 500*time.Millisecond {
		t.Fatalf("default timeout took %s", elapsed)
	} else {
		t.Logf("default 100ms deadline: %s", elapsed)
	}
	assertHealthy(t)
	for _, src := range []string{
		`export default () => { while(true) {} }`,
		`while(true) {} export default () => 1`,
		`export default () => ({toJSON() { while(true) {} }})`,
		`export default () => { throw {toString() { while(true) {} }} }`,
	} {
		start := time.Now()
		_, err := Run(context.Background(), src, json.RawMessage(`null`), Limits{Timeout: 30 * time.Millisecond})
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected deadline, got %v", err)
		}
		if elapsed := time.Since(start); elapsed > 500*time.Millisecond {
			t.Fatalf("termination took %s", elapsed)
		}
		assertHealthy(t)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := Run(ctx, `export default () => 1`, json.RawMessage(`null`), Limits{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("got %v", err)
	}
	ctx, cancel = context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	_, err = Run(ctx, `export default () => { while(true) {} }`, json.RawMessage(`null`), Limits{Timeout: time.Second})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("parent deadline: %v", err)
	}
	assertHealthy(t)
}

func TestMemoryLimitAndRecovery(t *testing.T) {
	warm(t)
	for _, src := range []string{
		`export default () => new ArrayBuffer(64 * 1024 * 1024)`,
		`export default () => { const a = []; while(true) a.push(new Uint8Array(1024 * 1024)); }`,
		`export default () => "x".repeat(64 * 1024 * 1024)`,
		`export default () => { try { new ArrayBuffer(64 * 1024 * 1024) } catch(e) {} return 1 }`,
	} {
		_, err := Run(context.Background(), src, json.RawMessage(`null`), Limits{})
		if !errors.Is(err, ErrMemoryLimit) {
			t.Fatalf("expected memory limit, got %v", err)
		}
		assertHealthy(t)
	}
	// A custom cap must be enforced for allocations below the default 32 MiB.
	_, err := Run(context.Background(), `export default () => new ArrayBuffer(20 * 1024 * 1024)`, json.RawMessage(`null`), Limits{MemoryBytes: 16 << 20})
	if !errors.Is(err, ErrMemoryLimit) {
		t.Fatalf("custom memory limit: %v", err)
	}
	got, err := Run(context.Background(), `export default () => new ArrayBuffer(20 * 1024 * 1024).byteLength`, json.RawMessage(`null`), Limits{})
	if err != nil || string(got) != "20971520" {
		t.Fatalf("smaller cap leaked into next call: %s, %v", got, err)
	}
	for _, limits := range []Limits{{MemoryBytes: 1}, {MemoryBytes: 1<<32 + 1}, {Timeout: -1}} {
		if _, err := Run(context.Background(), `export default () => 1`, json.RawMessage(`null`), limits); err == nil {
			t.Fatalf("accepted limits %+v", limits)
		}
	}
	assertHealthy(t)
}

func TestHostCapabilitiesUnavailable(t *testing.T) {
	warm(t)
	for _, expr := range []string{
		`fetch("https://example.com")`, `require("fs").readFileSync("/etc/passwd")`,
		`process.env`, `Deno.readTextFile("/etc/passwd")`, `std.open("/etc/passwd", "r")`,
		`os.exec(["id"])`, `new WebSocket("ws://localhost")`, `loadScript("/etc/passwd")`,
	} {
		_, err := Run(context.Background(), `export default () => `+expr, json.RawMessage(`null`), Limits{})
		if err == nil || !strings.Contains(err.Error(), "ReferenceError") {
			t.Fatalf("%s: got %v", expr, err)
		}
	}
	for _, name := range []string{"qjs:std", "qjs:os", "std", "os", "fs", "/etc/passwd", "https://example.com/code.js"} {
		src := fmt.Sprintf(`import * as host from %q; export default () => host`, name)
		if _, err := Run(context.Background(), src, json.RawMessage(`null`), Limits{}); err == nil {
			t.Fatalf("import %s succeeded", name)
		}
	}
	// Dynamic imports cannot load host modules either. Returning their promise is
	// rejected rather than silently serializing it as an empty object.
	if _, err := Run(context.Background(), `export default () => import("qjs:os")`, json.RawMessage(`null`), Limits{}); err == nil {
		t.Fatal("dynamic import succeeded")
	}
}

func TestConcurrentIsolation(t *testing.T) {
	warm(t)
	var wg sync.WaitGroup
	for i := range 12 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			src := `export default input => { if (globalThis.secret !== undefined) throw new Error("leaked"); globalThis.secret = input; return input; }`
			input := json.RawMessage(fmt.Sprintf(`{"user":%d}`, i))
			got, err := Run(context.Background(), src, input, Limits{Timeout: time.Second})
			if err != nil || string(got) != string(input) {
				t.Errorf("call %d: %s %v", i, got, err)
			}
		}()
	}
	// Failed instances must not close or poison a healthy concurrent instance.
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, err := Run(context.Background(), `export default () => { while(true) {} }`, json.RawMessage(`null`), Limits{})
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Errorf("concurrent timeout: %v", err)
		}
	}()
	go func() {
		defer wg.Done()
		_, err := Run(context.Background(), `export default () => new ArrayBuffer(20 * 1024 * 1024)`, json.RawMessage(`null`), Limits{Timeout: time.Second, MemoryBytes: 16 << 20})
		if !errors.Is(err, ErrMemoryLimit) {
			t.Errorf("concurrent memory: %v", err)
		}
	}()
	wg.Wait()
	assertHealthy(t)
}

func BenchmarkRun(b *testing.B) {
	warm(b)
	src := `export default input => ({match: true, tag: "case:" + input.event.payload.case_no})`
	input := json.RawMessage(`{"event":{"type":"mail","payload":{"case_no":"1234"}}}`)
	// Warm instantiation and Go allocation paths as well as engine compilation.
	for range 10 {
		if _, err := Run(context.Background(), src, input, Limits{}); err != nil {
			b.Fatal(err)
		}
	}
	samples := make([]time.Duration, b.N)
	b.ReportAllocs()
	b.ResetTimer()
	for i := range b.N {
		start := time.Now()
		if _, err := Run(context.Background(), src, input, Limits{}); err != nil {
			b.Fatal(err)
		}
		samples[i] = time.Since(start)
	}
	b.StopTimer()
	slices.Sort(samples)
	p95 := samples[(len(samples)-1)*95/100]
	b.ReportMetric(float64(p95.Nanoseconds())/1e6, "p95-ms")
	b.Logf("%s/%s %s: n=%d p95=%s", runtime.GOOS, runtime.GOARCH, runtime.Version(), b.N, p95)
	if p95 >= 20*time.Millisecond {
		b.Fatalf("P95 %s exceeds 20ms", p95)
	}
}
