// Package codemode owns the sandbox program protocol; it never executes user
// code in the runner process.
package codemode

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
)

type Input struct {
	Code         string           `json:"code"`
	Force        bool             `json:"force"`
	Tools        []lazytools.Tool `json:"tools"`
	Declarations string           `json:"declarations"`
	CWD          string           `json:"cwd"`
	AuditDir     string           `json:"auditDir"`
}
type Call struct {
	ID        string         `json:"id"`
	Tool      string         `json:"tool"`
	Arguments map[string]any `json:"arguments"`
}
type Record struct {
	ID         string `json:"id"`
	Tool       string `json:"tool"`
	Status     string `json:"status"`
	DurationMS int64  `json:"duration_ms"`
	Audit      string `json:"audit"`
}
type Result struct {
	ConnectorAuthorizations []map[string]any `json:"connector_authorizations,omitempty"`
	Status                  string           `json:"status"`
	Outputs                 []any            `json:"outputs"`
	Calls                   []Record         `json:"calls"`
	Diagnostics             any              `json:"diagnostics,omitempty"`
	Contracts               any              `json:"contracts,omitempty"`
	Error                   string           `json:"error,omitempty"`
}
type Invoke func(context.Context, Call) (any, error)
type Save func(context.Context, string, []byte) error

// RuntimeDirectory is fixed in released images; source checkouts use the
// package's npm-ci directory. No runtime dependency downloads are performed.
func RuntimeDirectory() (string, error) {
	_, file, _, _ := runtime.Caller(0)
	for _, dir := range []string{"/opt/blade/code-mode", filepath.Join(filepath.Dir(file), "runtime")} {
		if _, err := os.Stat(filepath.Join(dir, "node_modules/typescript/lib/typescript.js")); err == nil {
			return dir, nil
		}
	}
	return "", errors.New("Code Mode 运行库未准备；开发环境请在 ba/internal/runner/codemode/runtime 执行 npm ci --bin-links=false")
}
func Declarations(tools []lazytools.Tool) string {
	domains := map[string]map[string][]lazytools.Tool{}
	for _, tool := range tools {
		parts := lazytools.ProgramPath(tool)
		if domains[parts[0]] == nil {
			domains[parts[0]] = map[string][]lazytools.Tool{}
		}
		domains[parts[0]][parts[1]] = append(domains[parts[0]][parts[1]], tool)
	}
	text := "declare const ba: {\n"
	for _, domain := range []string{"platform", "userSkills", "lazytools"} {
		text += "readonly " + domain + ": {\n"
		names := []string{}
		for name := range domains[domain] {
			names = append(names, name)
		}
		sort.Strings(names)
		for _, name := range names {
			text += "readonly " + name + ": {\n"
			for _, tool := range domains[domain][name] {
				method := lazytools.ProgramPath(tool)[2]
				text += method + ": (args: " + lazytools.TypeScript(tool.InputSchema) + ") => Promise<" + lazytools.ReturnType(tool) + ">;\n"
			}
			text += "};\n"
		}
		text += "};\n"
	}
	return text + "};\ndeclare function text(value: unknown): void;\ndeclare function artifact(path: string): void;\n"
}

type programMessage struct {
	Kind string `json:"kind"`
	Call
	RawArguments json.RawMessage `json:"arguments"`
	Value        any             `json:"value"`
	Status       string          `json:"status"`
	Error        string          `json:"error"`
	Diagnostics  any             `json:"diagnostics"`
	Contracts    any             `json:"contracts"`
}
type completedCall struct {
	call     Call
	value    any
	err      error
	duration time.Duration
}

func Run(ctx context.Context, pipe io.ReadWriteCloser, input Input, invoke Invoke, save Save) (out Result) {
	out.Status = "runtime_error"
	out.Outputs = []any{}
	out.Calls = []Record{}
	ctx, cancel := context.WithCancel(ctx)
	replies := make(chan completedCall, 1)
	active := false
	var current Call
	queue := []Call{}
	record := func(completed completedCall) map[string]any {
		reply := map[string]any{"id": completed.call.ID, "value": completed.value}
		status := "completed"
		if completed.err != nil {
			reply["error"] = completed.err.Error()
			status = "tool_error"
		}
		if errors.Is(completed.err, context.Canceled) || errors.Is(completed.err, context.DeadlineExceeded) {
			status = "interrupted"
		}
		audit := filepath.Join(input.AuditDir, completed.call.ID+".json")
		entry := Record{ID: completed.call.ID, Tool: completed.call.Tool, Status: status, DurationMS: completed.duration.Milliseconds(), Audit: audit}
		payload, _ := json.Marshal(map[string]any{"call": completed.call, "response": reply, "record": entry})
		out.Calls = append(out.Calls, entry)
		auditCtx, auditCancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		err := save(auditCtx, audit, payload)
		auditCancel()
		if err != nil {
			out.Status = "runtime_error"
			out.Error = fmt.Sprintf("工具已返回，但审计产物保存失败: %v", err)
			return nil
		}
		return reply
	}
	// A separate reader lets program completion/exception cancel a tool which
	// is still executing. Calls use one worker, preserving ordinary lazy-tool
	// ordering and avoiding concurrent mutations of the dispatcher's workspace.
	defer func() {
		cancel()
		if err := pipe.Close(); err != nil {
			out.Status = "stop_unconfirmed"
			out.Error = fmt.Sprintf("程序停止未确认: %v", err)
		}
		if active {
			select {
			case completed := <-replies:
				record(completed)
			case <-time.After(10 * time.Second):
				out.Calls = append(out.Calls, Record{ID: current.ID, Tool: current.Tool, Status: "stop_unconfirmed"})
				out.Status = "stop_unconfirmed"
				out.Error = "未结束工具的停止状态未确认"
			}
		}
	}()
	go func() { <-ctx.Done(); _ = pipe.Close() }()
	encoder := json.NewEncoder(pipe)
	if err := encoder.Encode(input); err != nil {
		out.Error = err.Error()
		if ctx.Err() != nil {
			out.Status = "interrupted"
		}
		return
	}
	messages := make(chan programMessage)
	readErrors := make(chan error, 1)
	go func() {
		scanner := bufio.NewScanner(pipe)
		scanner.Buffer(make([]byte, 32<<10), 4<<20)
		for scanner.Scan() {
			var message programMessage
			if err := json.Unmarshal(scanner.Bytes(), &message); err != nil {
				readErrors <- err
				return
			}
			select {
			case messages <- message:
			case <-ctx.Done():
				return
			}
		}
		err := scanner.Err()
		if err == nil {
			err = errors.New("程序退出但未返回完成消息")
		}
		readErrors <- err
	}()
	allowed := map[string]bool{}
	for _, tool := range input.Tools {
		allowed[tool.Tool] = true
	}
	seen := map[string]bool{}
	outputBytes := 0
	for {
		if !active && len(queue) > 0 && ctx.Err() == nil {
			current = queue[0]
			queue = queue[1:]
			active = true
			go func(call Call) {
				started := time.Now()
				var value any
				var err error
				if !allowed[call.Tool] {
					err = errors.New("工具未发现，请先 lazy_tool_search")
				} else if call.Arguments == nil {
					err = errors.New("工具参数必须是对象")
				} else {
					value, err = invoke(ctx, call)
				}
				replies <- completedCall{call: call, value: value, err: err, duration: time.Since(started)}
			}(current)
		}
		select {
		case <-ctx.Done():
			out.Status = "interrupted"
			out.Error = ctx.Err().Error()
			return
		case err := <-readErrors:
			if ctx.Err() != nil {
				out.Status = "interrupted"
			}
			out.Error = err.Error()
			return
		case completed := <-replies:
			active = false
			reply := record(completed)
			if reply == nil {
				return
			}
			if err := encoder.Encode(reply); err != nil {
				if ctx.Err() != nil {
					out.Status = "interrupted"
				}
				out.Error = err.Error()
				return
			}
		case message := <-messages:
			switch message.Kind {
			case "text":
				encoded, _ := json.Marshal(message.Value)
				outputBytes += len(encoded)
				if outputBytes > 64<<10 {
					out.Error = "显式输出超过 64 KiB，请输出摘要或使用 artifact(path)"
					return
				}
				out.Outputs = append(out.Outputs, message.Value)
			case "call":
				number, err := strconv.Atoi(message.ID)
				if err != nil || number < 1 || seen[message.ID] {
					out.Error = "无效或重复的工具调用 ID"
					return
				}
				seen[message.ID] = true
				if json.Unmarshal(message.RawArguments, &message.Call.Arguments) != nil {
					message.Call.Arguments = nil
				}
				queue = append(queue, message.Call)
			case "done":
				out.Status = message.Status
				out.Error = message.Error
				out.Diagnostics = message.Diagnostics
				out.Contracts = message.Contracts
				return
			default:
				out.Error = "未知程序协议消息"
				return
			}
		}
	}
}
