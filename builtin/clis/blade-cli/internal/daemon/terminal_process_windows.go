//go:build windows

package daemon

import (
	"context"
	"fmt"
	"strings"

	"github.com/terrywh/conpty"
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

type windowsTerminalProcess struct {
	pty *conpty.ConPty
}

func startTerminalProcess(params terminalProcessStartParams) (terminalProcess, error) {
	if len(params.env) == 0 {
		return nil, fmt.Errorf("terminal environment is empty")
	}
	commandLine := windowsCommandLine(params.path, params.args)
	pty, err := conpty.Start(
		commandLine,
		conpty.ConPtyDimensions(int(params.cols), int(params.rows)),
		conpty.ConPtyWorkDir(params.cwd),
	)
	if err != nil {
		return nil, err
	}
	return &windowsTerminalProcess{pty: pty}, nil
}

func (p *windowsTerminalProcess) Read(data []byte) (int, error)  { return p.pty.Read(data) }
func (p *windowsTerminalProcess) Write(data []byte) (int, error) { return p.pty.Write(data) }
func (p *windowsTerminalProcess) Close() error                   { return p.pty.Close() }

func (p *windowsTerminalProcess) resize(rows, cols uint16) error {
	return p.pty.Resize(int(cols), int(rows))
}

func (p *windowsTerminalProcess) wait() int {
	exitCode, err := p.pty.Wait(context.Background())
	if err != nil {
		return -1
	}
	return int(exitCode)
}

func (p *windowsTerminalProcess) stop() {
	_ = p.pty.Close()
}

// windowsCommandLine follows CommandLineToArgvW-compatible quoting rules for
// paths and arguments passed to CreateProcess. ConPTY accepts one command line
// rather than the exec.Cmd argument vector used on Unix.
func windowsCommandLine(path string, args []string) string {
	parts := make([]string, 0, len(args)+1)
	parts = append(parts, quoteWindowsArg(path))
	for _, arg := range args {
		parts = append(parts, quoteWindowsArg(arg))
	}
	return strings.Join(parts, " ")
}

func quoteWindowsArg(value string) string {
	if value == "" {
		return `""`
	}
	var builder strings.Builder
	builder.WriteByte('"')
	backslashes := 0
	for _, r := range value {
		switch r {
		case '\\':
			backslashes++
		case '"':
			builder.WriteString(strings.Repeat(`\`, backslashes*2+1))
			builder.WriteRune(r)
			backslashes = 0
		default:
			if backslashes > 0 {
				builder.WriteString(strings.Repeat(`\`, backslashes))
				backslashes = 0
			}
			builder.WriteRune(r)
		}
	}
	if backslashes > 0 {
		builder.WriteString(strings.Repeat(`\`, backslashes*2))
	}
	builder.WriteByte('"')
	return builder.String()
}
