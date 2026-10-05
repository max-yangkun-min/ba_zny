package daemon

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/daemonrpc"
)

// This owner exists only on the sandbox TCP channel. Desktop/Unix RPC gains
// no plugin behavior. Closing the connection kills every owned process group.
type mcpStdioOwner struct {
	mu        sync.Mutex
	processes map[string]*stdioProcess
	closed    bool
}
type stdioProcess struct {
	command *exec.Cmd
	group   processGroupHandle
	input   io.WriteCloser
	writeMu sync.Mutex
	done    chan struct{}
}

func (p *stdioProcess) stop() error {
	_ = p.input.Close()
	_ = signalCommandProcessGroup(p.command, p.group, true)
	select {
	case <-p.done:
		return nil
	case <-time.After(10 * time.Second):
		return errors.New("插件进程未确认停止")
	}
}
func (o *mcpStdioOwner) close() {
	o.mu.Lock()
	o.closed = true
	processes := o.processes
	o.processes = nil
	o.mu.Unlock()
	for _, process := range processes {
		_ = process.stop()
	}
}
func (o *mcpStdioOwner) handle(method string, raw json.RawMessage, emit func([]byte)) response {
	switch method {
	case daemonrpc.MethodMCPOpen:
		var params daemonrpc.MCPOpenParams
		if json.Unmarshal(raw, &params) != nil || params.ID == "" || params.Command == "" {
			return errorResponse(errors.New("插件启动参数无效"))
		}
		if params.Archive != "" {
			if err := unpackMCPPackage(params.Archive, params.PackageRoot); err != nil {
				return errorResponse(errors.New("插件包准备失败"))
			}
		}
		if params.DataDir != "" {
			if err := os.MkdirAll(params.DataDir, 0700); err != nil {
				return errorResponse(errors.New("插件数据目录不可用"))
			}
		}
		command := exec.Command(params.Command, params.Args...)
		command.Dir = params.CWD
		command.Env = os.Environ()
		for key, value := range params.Env {
			command.Env = append(command.Env, key+"="+value)
		}
		configureCommandProcessGroup(command)
		input, err := command.StdinPipe()
		if err != nil {
			return errorResponse(err)
		}
		output, err := command.StdoutPipe()
		if err != nil {
			input.Close()
			return errorResponse(err)
		}
		// Plugin stderr never enters protocol/model output or platform logs.
		command.Stderr = io.Discard
		o.mu.Lock()
		if o.closed || o.processes[params.ID] != nil {
			o.mu.Unlock()
			input.Close()
			output.Close()
			return errorResponse(errors.New("插件连接已关闭或存在"))
		}
		if err := command.Start(); err != nil {
			o.mu.Unlock()
			input.Close()
			output.Close()
			return errorResponse(err)
		}
		process := &stdioProcess{command: command, group: retainCommandProcessGroup(command), input: input, done: make(chan struct{})}
		if o.processes == nil {
			o.processes = map[string]*stdioProcess{}
		}
		o.processes[params.ID] = process
		o.mu.Unlock()
		emit(nil) // Ready acknowledgement before the first protocol write.
		if err := resumeCommandProcess(command); err != nil {
			_ = signalCommandProcessGroup(command, process.group, true)
		}
		buffer := make([]byte, 32<<10)
		for {
			n, err := output.Read(buffer)
			if n > 0 {
				emit(buffer[:n])
			}
			if err != nil {
				break
			}
		}
		_ = command.Wait()
		closeCommandProcessGroup(process.group)
		close(process.done)
		o.mu.Lock()
		delete(o.processes, params.ID)
		o.mu.Unlock()
		return response{OK: true, Result: map[string]bool{"closed": true}}
	case daemonrpc.MethodMCPWrite, daemonrpc.MethodMCPClose:
		var params daemonrpc.MCPWriteParams
		if json.Unmarshal(raw, &params) != nil {
			return errorResponse(errors.New("插件输入无效"))
		}
		o.mu.Lock()
		process := o.processes[params.ID]
		o.mu.Unlock()
		if process == nil {
			return errorResponse(errors.New("插件连接已关闭"))
		}
		if method == daemonrpc.MethodMCPClose {
			if err := process.stop(); err != nil {
				return errorResponse(err)
			}
			return response{OK: true, Result: map[string]bool{"closed": true}}
		}
		data, err := base64.StdEncoding.DecodeString(params.Data)
		if err != nil || len(data) > 512<<10 {
			return errorResponse(errors.New("插件输入超过上限"))
		}
		process.writeMu.Lock()
		_, err = process.input.Write(data)
		process.writeMu.Unlock()
		if err != nil {
			return errorResponse(errors.New("插件输入失败"))
		}
		return response{OK: true, Result: map[string]bool{"written": true}}
	}
	return errorResponse(errors.New("插件操作无效"))
}
