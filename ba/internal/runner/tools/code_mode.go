package tools

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/runner/codemode"
	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
)

func (d *Dispatcher) codeMode(ctx context.Context, args map[string]any) (output loop.ToolResult) {
	if d.spec.Mode != "executing" {
		return toolError("规划模式不能执行程序")
	}
	for key := range args {
		if key != "code" && key != "force" {
			return toolError("仅接受 code 和可选 force")
		}
	}
	code, ok := args["code"].(string)
	if !ok || code == "" {
		return toolError("code 必须是非空字符串")
	}
	force := false
	if value, exists := args["force"]; exists {
		var ok bool
		force, ok = value.(bool)
		if !ok {
			return toolError("force 必须是 boolean")
		}
	}
	defer func() {
		if err := d.closeSkillMCP(); err != nil {
			var previous any
			_ = json.Unmarshal([]byte(output.Output), &previous)
			output.Output = jsonResult(map[string]any{"status": "stop_unconfirmed", "error": err.Error(), "result": previous}).Output
			output.IsError = true
			output.Interrupted = true
			output.Canceled = false
		}
	}()
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	tools := []lazytools.Tool{}
	d.lazyMu.Lock()
	for _, tool := range d.discovered {
		tools = append(tools, tool)
	}
	d.lazyMu.Unlock()
	sort.Slice(tools, func(i, j int) bool { return tools[i].Tool < tools[j].Tool })
	source, err := codemode.RuntimeDirectory()
	if err != nil {
		return toolError(err.Error())
	}
	driver, err := os.ReadFile(filepath.Join(source, "runtime.mjs"))
	if err != nil {
		return toolError(err.Error())
	}
	lock, err := os.ReadFile(filepath.Join(source, "package-lock.json"))
	if err != nil {
		return toolError(err.Error())
	}
	digest := sha256.Sum256(append(driver, lock...))
	root := "/tmp/blade-code-mode/" + hex.EncodeToString(digest[:12])
	if err = d.execution.EnsureRunning(ctx); err != nil {
		return environmentError(err)
	}
	binding, err := execution.CodeModeBinding(ctx, d.execution)
	if err != nil {
		return environmentError(err)
	}
	runCWD := d.cwd()
	command := execution.StdioCommand{Command: "node", Args: []string{path.Join(root, "runtime.mjs")}, CWD: runCWD, Env: d.env}
	info, err := d.execution.Stat(ctx, path.Join(root, ".blade-mcp-ready"))
	if err != nil {
		return environmentError(err)
	}
	if !info.Exists {
		command.PackageSource = source
		command.PackageRoot = root
	}
	pipe, err := execution.OpenSandboxStdio(ctx, binding, command)
	if err != nil {
		return environmentError(err)
	}
	var id [16]byte
	if _, err = rand.Read(id[:]); err != nil {
		pipe.Close()
		return toolError(err.Error())
	}
	auditDir := path.Join(runCWD, ".blade/code-mode", hex.EncodeToString(id[:]))
	var evidenceMu sync.Mutex
	evidenceByCall := map[string][]sessionmcp.Evidence{}
	var authorizations []map[string]any
	result := codemode.Run(ctx, pipe, codemode.Input{Code: code, Force: force, Tools: tools, Declarations: codemode.Declarations(tools), CWD: runCWD, AuditDir: auditDir}, func(ctx context.Context, call codemode.Call) (any, error) {
		invocation := sessionmcp.InvocationFromContext(ctx)
		invocation.InnerCallID = call.ID
		ctx = sessionmcp.WithInvocation(ctx, invocation)
		called := d.runLazy(ctx, call.Tool, call.Arguments, nil, true)
		evidenceMu.Lock()
		authorizations = append(authorizations, connectorAuthorizations(called.Metadata)...)
		if !called.IsError && !called.Interrupted && !called.Canceled {
			evidenceByCall[call.ID] = called.Evidence
		}
		evidenceMu.Unlock()
		if called.IsError || called.Interrupted {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, errors.New(called.Output)
		}
		var value any
		raw := []byte(called.Output)
		if len(called.ProgramValue) > 0 {
			raw = called.ProgramValue
		}
		if json.Unmarshal(raw, &value) != nil {
			value = called.Output
		}
		return value, nil
	}, func(ctx context.Context, name string, data []byte) error {
		var audit map[string]any
		if err := json.Unmarshal(data, &audit); err != nil {
			return err
		}
		callID := strings.TrimSuffix(path.Base(name), ".json")
		evidenceMu.Lock()
		audit["evidence"] = evidenceByCall[callID]
		evidenceMu.Unlock()
		data, err := json.Marshal(audit)
		if err != nil {
			return err
		}
		return d.execution.WriteFile(ctx, name, data)
	})
	evidenceMu.Lock()
	result.ConnectorAuthorizations = authorizations
	evidenceMu.Unlock()
	output = jsonResult(result)
	output.IsError = result.Status != "completed"
	evidenceMu.Lock()
	output.CompletedEvidence = completedCallEvidence(result.Calls, evidenceByCall)
	evidenceMu.Unlock()
	output.Interrupted = result.Status == "stop_unconfirmed"
	output.Canceled = result.Status == "interrupted"
	// Existing tool-result persistence and projections carry this exact body to
	// streaming, history and all SDK hosts. Raw tool arrays stay in audit files.
	return output
}

// Only calls with a confirmed successful result contribute citations.
func completedCallEvidence(calls []codemode.Record, byCall map[string][]sessionmcp.Evidence) []sessionmcp.Evidence {
	var evidence []sessionmcp.Evidence
	for _, call := range calls {
		if call.Status == "completed" {
			evidence = append(evidence, byCall[call.ID]...)
		}
	}
	return evidence
}

// The Host -> runner HTTP hop decodes metadata arrays as []any.
func connectorAuthorizations(metadata map[string]any) []map[string]any {
	raw, err := json.Marshal(metadata["connector_authorizations"])
	if err != nil {
		return nil
	}
	var requests []map[string]any
	if json.Unmarshal(raw, &requests) != nil {
		return nil
	}
	return requests
}
