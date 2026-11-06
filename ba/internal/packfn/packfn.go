// Package packfn runs small synchronous JavaScript functions in isolated WASM instances.
package packfn

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	quickjs "github.com/aperturerobotics/go-quickjs-wasi-reactor"
	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
	"github.com/tetratelabs/wazero/experimental"
	"github.com/tetratelabs/wazero/imports/wasi_snapshot_preview1"
)

const (
	DefaultTimeout            = 100 * time.Millisecond
	DefaultMemoryBytes uint64 = 32 << 20
	wasmPageBytes             = 65536
)

// Limits applies to the whole invocation, including instantiation and JSON conversion.
// Zero fields use the defaults. MemoryBytes bounds WASM linear memory, including
// the engine's stack and heap; it does not include shared compiled code or Go memory.
type Limits struct {
	Timeout     time.Duration
	MemoryBytes uint64
}

var ErrMemoryLimit = errors.New("packfn: memory limit exceeded")

type engine struct {
	runtime wazero.Runtime
	module  wazero.CompiledModule
	err     error
}

var (
	startEngine sync.Once
	engineReady = make(chan struct{})
	shared      engine
)

// Warmup compiles the embedded engine once, without executing package code.
// Call at startup to keep cold compilation out of the first invocation's budget.
// Compilation continues if this caller cancels; later callers share its result.
func Warmup(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	startEngine.Do(func() {
		go func() {
			defer close(engineReady)
			setup := context.Background()
			shared.runtime = wazero.NewRuntimeWithConfig(setup,
				wazero.NewRuntimeConfig().WithCloseOnContextDone(true))
			if _, shared.err = wasi_snapshot_preview1.Instantiate(setup, shared.runtime); shared.err == nil {
				shared.module, shared.err = shared.runtime.CompileModule(setup, quickjs.QuickJSWASM)
			}
			if shared.err != nil {
				_ = shared.runtime.Close(setup)
			}
		}()
	})
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-engineReady:
		return shared.err
	}
}

// Run invokes the default export of an ES module: export default function(input) {...}.
// Input must be valid JSON. The function must return a JSON-serializable value;
// promises and top-level await are unsupported. Every invocation gets fresh memory
// and JS globals. No module loader, std/os helpers, host callbacks, filesystem,
// environment, network, or process access is installed.
func Run(ctx context.Context, src string, input json.RawMessage, limits Limits) (output json.RawMessage, err error) {
	if limits.Timeout == 0 {
		limits.Timeout = DefaultTimeout
	}
	if limits.MemoryBytes == 0 {
		limits.MemoryBytes = DefaultMemoryBytes
	}
	if limits.Timeout < 0 || limits.MemoryBytes > 1<<32 {
		return nil, errors.New("packfn: invalid limits")
	}
	ctx, cancel := context.WithTimeout(ctx, limits.Timeout)
	defer cancel()
	if err = ctx.Err(); err != nil {
		return nil, err
	}
	if err = Warmup(ctx); err != nil {
		return nil, err
	}
	if !json.Valid(input) {
		return nil, errors.New("packfn: input must be valid JSON")
	}
	for _, memory := range shared.module.ExportedMemories() {
		if uint64(memory.Min())*wasmPageBytes > limits.MemoryBytes {
			return nil, fmt.Errorf("%w: limit below engine minimum", ErrMemoryLimit)
		}
	}
	mem := &boundedMemory{limit: limits.MemoryBytes / wasmPageBytes * wasmPageBytes}
	ctx = experimental.WithMemoryAllocator(ctx, experimental.MemoryAllocatorFunc(func(_, _ uint64) experimental.LinearMemory {
		return mem
	}))
	defer func() {
		if ctx.Err() != nil {
			output, err = nil, ctx.Err()
		} else if mem.exceeded {
			output, err = nil, ErrMemoryLimit
		}
	}()
	// Empty module name allows concurrent instances on the shared runtime. Default
	// WASI config has no mounts, environment, inherited streams, or real clocks.
	mod, err := shared.runtime.InstantiateModule(ctx, shared.module,
		wazero.NewModuleConfig().WithName("").WithStartFunctions("_initialize"))
	if err != nil {
		return nil, fmt.Errorf("packfn: instantiate: %w", err)
	}
	defer mod.Close(context.Background())
	guest := guest{ctx: ctx, mod: mod}
	rt, err := guest.call(quickjs.ExportJSNewRuntime)
	if err != nil {
		return nil, err
	}
	if rt == 0 {
		return nil, ErrMemoryLimit
	}
	guest.jsctx, err = guest.call(quickjs.ExportJSNewContext, rt)
	if err != nil {
		return nil, err
	}
	if guest.jsctx == 0 {
		return nil, ErrMemoryLimit
	}
	// Compile as a real ES module, rather than rewriting the default export.
	if _, err = guest.eval(src, "pack.js", quickjs.JSEvalTypeModule|quickjs.JSEvalFlagCompile); err != nil {
		return nil, err
	}
	inputText, _ := json.Marshal(string(input))
	invocation := `import fn from "pack.js";
const result = fn(JSON.parse(` + string(inputText) + `));
if (result && typeof result.then === "function") throw new TypeError("packfn requires a synchronous result");
const text = JSON.stringify(result);
if (text === undefined) throw new TypeError("packfn result is not JSON");
globalThis.__packfn_result = text;`
	value, err := guest.eval(invocation, "invoke.js", quickjs.JSEvalTypeModule)
	if err != nil {
		return nil, err
	}
	state, err := guest.call(quickjs.ExportJSPromiseState, guest.jsctx, value)
	if err != nil {
		return nil, err
	}
	switch state {
	case 0:
		return nil, errors.New("packfn: asynchronous modules are unsupported")
	case 2:
		exception, callErr := guest.call(quickjs.ExportJSPromiseResult, guest.jsctx, value)
		if callErr != nil {
			return nil, callErr
		}
		return nil, guest.exception(exception)
	}
	result, err := guest.eval("globalThis.__packfn_result", "result.js", quickjs.JSEvalTypeGlobal)
	if err != nil {
		return nil, err
	}
	if int32(result>>32) != quickjs.JSTagString {
		return nil, errors.New("packfn: result is not JSON text")
	}
	text, err := guest.text(result)
	if err != nil {
		return nil, err
	}
	if !json.Valid([]byte(text)) {
		return nil, errors.New("packfn: result is not valid JSON")
	}
	return json.RawMessage(text), nil
}

// boundedMemory enforces the entire guest's budget, including ArrayBuffer and C
// allocations that may not be counted by QuickJS's JS_SetMemoryLimit on WASI.
// It is owned by one invocation, so no locks are needed. A refused growth remains
// an invocation failure even if JS catches the allocation exception.
type boundedMemory struct {
	data     []byte
	limit    uint64
	exceeded bool
}

func (m *boundedMemory) Reallocate(size uint64) []byte {
	if size > m.limit {
		m.exceeded = true
		return nil
	}
	if size > uint64(cap(m.data)) {
		capacity := min(max(size, uint64(cap(m.data))*2), m.limit)
		next := make([]byte, size, capacity)
		copy(next, m.data)
		m.data = next
	}
	m.data = m.data[:size]
	return m.data
}

func (m *boundedMemory) Free() { m.data = nil }

type guest struct {
	ctx   context.Context
	mod   api.Module
	jsctx uint64
}

func (g *guest) call(name string, args ...uint64) (uint64, error) {
	fn := g.mod.ExportedFunction(name)
	if fn == nil {
		return 0, fmt.Errorf("packfn: missing engine export %s", name)
	}
	values, err := fn.Call(g.ctx, args...)
	if err != nil {
		return 0, fmt.Errorf("packfn: %s: %w", name, err)
	}
	if len(values) == 0 {
		return 0, nil
	}
	return values[0], nil
}

func (g *guest) alloc(text string) (uint64, error) {
	ptr, err := g.call(quickjs.ExportMalloc, uint64(len(text)+1))
	if err != nil {
		return 0, err
	}
	if ptr == 0 {
		return 0, ErrMemoryLimit
	}
	if !g.mod.Memory().Write(uint32(ptr), append([]byte(text), 0)) {
		return 0, errors.New("packfn: invalid engine pointer")
	}
	return ptr, nil
}

func (g *guest) eval(src, filename string, flags uint64) (uint64, error) {
	code, err := g.alloc(src)
	if err != nil {
		return 0, err
	}
	name, err := g.alloc(filename)
	if err != nil {
		return 0, err
	}
	value, err := g.call(quickjs.ExportJSEval, g.jsctx, code, uint64(len(src)), name, flags)
	if err != nil {
		return 0, err
	}
	if int32(value>>32) == quickjs.JSTagException {
		exception, err := g.call(quickjs.ExportJSGetException, g.jsctx)
		if err != nil {
			return 0, err
		}
		return 0, g.exception(exception)
	}
	return value, nil
}

func (g *guest) exception(value uint64) error {
	text, err := g.text(value)
	if err != nil {
		return fmt.Errorf("packfn: JavaScript exception: %w", err)
	}
	return fmt.Errorf("packfn: JavaScript exception: %s", text)
}

func (g *guest) text(value uint64) (string, error) {
	size, err := g.alloc("\x00\x00\x00\x00")
	if err != nil {
		return "", err
	}
	ptr, err := g.call(quickjs.ExportJSToCStringLen2, g.jsctx, size, value, 0)
	if err != nil {
		return "", err
	}
	if ptr == 0 {
		return "", errors.New("packfn: cannot convert JavaScript value to text")
	}
	length, ok := g.mod.Memory().ReadUint32Le(uint32(size))
	if !ok {
		return "", errors.New("packfn: invalid engine string length")
	}
	data, ok := g.mod.Memory().Read(uint32(ptr), length)
	if !ok {
		return "", errors.New("packfn: invalid engine string pointer")
	}
	// Copy before closing the instance. Its entire heap is discarded, so no
	// guest destructors are called after a timeout or allocation failure.
	return string(data), nil
}
