package codemode

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
)

type processPipe struct {
	io.ReadCloser
	io.Writer
	command *exec.Cmd
}

func (p *processPipe) Close() error {
	_ = p.command.Process.Kill()
	_ = p.ReadCloser.Close()
	return nil
}
func nodeProcess(t *testing.T) io.ReadWriteCloser {
	t.Helper()
	source, err := RuntimeDirectory()
	if err != nil {
		t.Skip(err)
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node is required for process integration")
	}
	command := exec.Command(node, filepath.Join(source, "runtime.mjs"))
	reader, err := command.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	writer, err := command.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err = command.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = command.Process.Kill(); _ = command.Wait() })
	return &processPipe{reader, writer, command}
}
func inputFor(t *testing.T, code string) Input {
	t.Helper()
	tool := lazytools.Binding(lazytools.Tool{Tool: "session:market/daily", InputSchema: map[string]any{"type": "object", "properties": map[string]any{"code": map[string]any{"type": "string"}}, "required": []string{"code"}}, OutputSchema: map[string]any{"type": "object", "properties": map[string]any{"bars": map[string]any{"type": "array", "items": map[string]any{"type": "number"}}}, "required": []string{"bars"}}})
	dir := t.TempDir()
	tools := []lazytools.Tool{tool}
	return Input{Code: code, Tools: tools, Declarations: Declarations(tools), CWD: dir, AuditDir: filepath.Join(dir, "audit")}
}
func TestGoBridgePreservesDataAndAuditsCaughtFailures(t *testing.T) {
	input := inputFor(t, `const data = await ba.lazytools.session_market.daily({code:"A"}); text(data.bars.length);
 try { await ba.lazytools.session_market.daily({code:"B"}); } catch(e) {text("caught");}`)
	calls := 0
	audits := map[string][]byte{}
	out := Run(context.Background(), nodeProcess(t), input, func(_ context.Context, call Call) (any, error) {
		calls++
		if call.Arguments["code"] == "B" {
			return nil, errors.New("market unavailable")
		}
		return map[string]any{"bars": make([]int, 100000)}, nil
	}, func(_ context.Context, name string, data []byte) error { audits[name] = data; return nil })
	if out.Status != "completed" || calls != 2 || len(out.Calls) != 2 || out.Calls[1].Status != "tool_error" {
		t.Fatalf("%+v calls=%d", out, calls)
	}
	model, _ := json.Marshal(out)
	if len(model) > 2048 || !strings.Contains(string(model), "100000") {
		t.Fatalf("raw data leaked or count lost: %s", model)
	}
	if len(audits[out.Calls[0].Audit]) < 200000 || !strings.Contains(string(audits[out.Calls[1].Audit]), "market unavailable") {
		t.Fatal("full audit results missing")
	}
}
func TestForceKeepsRuntimeToolValidation(t *testing.T) {
	input := inputFor(t, `await ba.lazytools.session_market.daily({code:42});`)
	input.Force = true
	calls := 0
	out := Run(context.Background(), nodeProcess(t), input, func(_ context.Context, call Call) (any, error) {
		calls++
		if _, ok := call.Arguments["code"].(string); !ok {
			return nil, errors.New("code must be string")
		}
		return nil, nil
	}, func(context.Context, string, []byte) error { return nil })
	if calls != 1 || out.Status != "tool_error" || !strings.Contains(out.Error, "code must be string") || out.Calls[0].Status != "tool_error" {
		t.Fatalf("%+v", out)
	}
}
func TestCancelProgramAndPendingCall(t *testing.T) {
	for _, code := range []string{`text("ready"); while (true) {}`, `await ba.lazytools.session_market.daily({code:"A"});`} {
		t.Run(code[:5], func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			input := inputFor(t, code)
			pipe := nodeProcess(t)
			if strings.Contains(code, "while") {
				pipe = &cancelOnTextPipe{ReadWriteCloser: pipe, cancel: cancel}
			}
			out := Run(ctx, pipe, input, func(ctx context.Context, _ Call) (any, error) { cancel(); <-ctx.Done(); return nil, ctx.Err() }, func(context.Context, string, []byte) error { return nil })
			if out.Status != "interrupted" {
				t.Fatalf("%+v", out)
			}
		})
	}
}
func TestBridgeCancellationClosesBlockedReader(t *testing.T) {
	server, client := io.Pipe()
	ctx, cancel := context.WithCancel(context.Background())
	pipe := &testPipe{reader: server, writer: io.Discard}
	done := make(chan Result, 1)
	go func() { done <- Run(ctx, pipe, Input{}, nil, nil) }()
	cancel()
	defer client.Close()
	select {
	case out := <-done:
		if out.Status != "interrupted" {
			t.Fatalf("%+v", out)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("cancel left protocol reader blocked")
	}
}

type testPipe struct {
	reader *io.PipeReader
	writer io.Writer
}

func (p *testPipe) Read(b []byte) (int, error)  { return p.reader.Read(b) }
func (p *testPipe) Write(b []byte) (int, error) { return p.writer.Write(b) }
func (p *testPipe) Close() error                { return p.reader.Close() }

// Cancel only once the CPU-bound program has actually begun executing.
type cancelOnTextPipe struct {
	io.ReadWriteCloser
	cancel context.CancelFunc
	seen   string
}

func (p *cancelOnTextPipe) Read(b []byte) (int, error) {
	n, err := p.ReadWriteCloser.Read(b)
	p.seen += string(b[:n])
	if strings.Contains(p.seen, `"kind":"text"`) {
		p.cancel()
	}
	return n, err
}

func TestImportsAlwaysBlockBeforeDispatch(t *testing.T) {
	for _, force := range []bool{false, true} {
		input := inputFor(t, `await ba.lazytools.session_market.daily({code:"A"}); if (false) { await import('node:fs'); }`)
		input.Force = force
		calls := 0
		out := Run(context.Background(), nodeProcess(t), input, func(context.Context, Call) (any, error) { calls++; return nil, nil }, func(context.Context, string, []byte) error { return nil })
		if calls != 0 || out.Status != "precheck_error" {
			t.Fatalf("%+v calls=%d", out, calls)
		}
	}
}

func TestMissingOutputSchemaAllowsCrossToolFields(t *testing.T) {
	input := inputFor(t, `const x = await ba.lazytools.session_market.daily({code:"A"}); await ba.lazytools.session_market.daily({code:x.rows[0].code});`)
	input.Tools[0].OutputSchema = nil
	input.Declarations = Declarations(input.Tools)
	calls := 0
	out := Run(context.Background(), nodeProcess(t), input, func(context.Context, Call) (any, error) {
		calls++
		return map[string]any{"rows": []any{map[string]any{"code": "B"}}}, nil
	}, func(context.Context, string, []byte) error { return nil })
	if out.Status != "completed" || calls != 2 {
		t.Fatalf("%+v calls=%d", out, calls)
	}
}

func TestTuplePrecheckUsesSchemaMinimumAndItems(t *testing.T) {
	for _, tc := range []struct {
		name, argument string
		minimum        int
		extra          any
		valid          bool
	}{
		{"short valid tuple", `["A"]`, 1, false, true},
		{"full valid tuple", `["A",2]`, 1, false, true},
		{"empty optional tuple", `[]`, 0, false, true},
		{"wrong optional type", `["A","bad"]`, 1, false, false},
		{"extra item forbidden", `["A",2,3]`, 1, false, false},
		{"default items unrestricted", `["A",2,true]`, 1, nil, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			input := inputFor(t, `await ba.lazytools.session_market.daily({code:`+tc.argument+`});`)
			tuple := map[string]any{"type": "array", "prefixItems": []any{map[string]any{"type": "string"}, map[string]any{"type": "number"}}, "minItems": tc.minimum}
			if tc.extra != nil {
				tuple["items"] = tc.extra
			}
			input.Tools[0].InputSchema = map[string]any{"type": "object", "properties": map[string]any{"code": tuple}, "required": []string{"code"}}
			input.Declarations = Declarations(input.Tools)
			calls := 0
			out := Run(context.Background(), nodeProcess(t), input, func(context.Context, Call) (any, error) { calls++; return map[string]any{"bars": []int{}}, nil }, func(context.Context, string, []byte) error { return nil })
			if tc.valid && (out.Status != "completed" || calls != 1) || !tc.valid && (out.Status != "precheck_error" || calls != 0) {
				t.Fatalf("%+v calls=%d", out, calls)
			}
		})
	}
}

func TestClosedEmptyObjectRejectsNonEmptyArgumentsBeforeDispatch(t *testing.T) {
	for _, argument := range []string{`"unexpected"`, `{extra:true}`, `{}`} {
		t.Run(argument, func(t *testing.T) {
			input := inputFor(t, `await ba.lazytools.session_market.daily(`+argument+`);`)
			input.Tools[0].InputSchema = map[string]any{"type": "object", "properties": map[string]any{}, "additionalProperties": false}
			input.Declarations = Declarations(input.Tools)
			calls := 0
			out := Run(context.Background(), nodeProcess(t), input, func(context.Context, Call) (any, error) { calls++; return nil, nil }, func(context.Context, string, []byte) error { return nil })
			if argument == `{}` {
				if calls != 1 || out.Status != "completed" {
					t.Fatalf("%+v", out)
				}
			} else if calls != 0 || out.Status != "precheck_error" {
				t.Fatalf("%+v calls=%d", out, calls)
			}
		})
	}
}

func TestForceInvalidArgumentShapeIsCatchableToolError(t *testing.T) {
	input := inputFor(t, `try { await ba.lazytools.session_market.daily("wrong"); } catch(e) { text("caught"); }`)
	input.Force = true
	calls := 0
	out := Run(context.Background(), nodeProcess(t), input, func(context.Context, Call) (any, error) { calls++; return nil, nil }, func(context.Context, string, []byte) error { return nil })
	if out.Status != "completed" || calls != 0 || len(out.Calls) != 1 || out.Calls[0].Status != "tool_error" || len(out.Outputs) != 1 || out.Outputs[0] != "caught" {
		t.Fatalf("%+v calls=%d", out, calls)
	}
}
