//go:build !windows

package daemon

import (
	"os"
	"os/exec"

	"github.com/creack/pty"
)

type terminalProcessStartParams struct {
	path string
	args []string
	cwd  string
	env  []string
	rows uint16
	cols uint16
}

type terminalProcess interface {
	Read([]byte) (int, error)
	Write([]byte) (int, error)
	Close() error
	resize(rows, cols uint16) error
	wait() int
	stop()
}

type unixTerminalProcess struct {
	cmd *exec.Cmd
	pty *os.File
}

func startTerminalProcess(params terminalProcessStartParams) (terminalProcess, error) {
	cmd := exec.Command(params.path, params.args...)
	cmd.Dir = params.cwd
	cmd.Env = params.env
	ptmx, err := pty.StartWithSize(cmd, &pty.Winsize{Rows: params.rows, Cols: params.cols})
	if err != nil {
		return nil, err
	}
	return &unixTerminalProcess{cmd: cmd, pty: ptmx}, nil
}

func (p *unixTerminalProcess) Read(data []byte) (int, error)  { return p.pty.Read(data) }
func (p *unixTerminalProcess) Write(data []byte) (int, error) { return p.pty.Write(data) }
func (p *unixTerminalProcess) Close() error                   { return p.pty.Close() }

func (p *unixTerminalProcess) resize(rows, cols uint16) error {
	return pty.Setsize(p.pty, &pty.Winsize{Rows: rows, Cols: cols})
}

func (p *unixTerminalProcess) wait() int {
	err := p.cmd.Wait()
	if err == nil {
		return 0
	}
	if exitErr, ok := err.(*exec.ExitError); ok {
		return exitErr.ExitCode()
	}
	return -1
}

func (p *unixTerminalProcess) stop() {
	_ = p.pty.Close()
	if p.cmd.Process != nil {
		_ = p.cmd.Process.Kill()
	}
}
