package execution

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/daemonrpc"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type StdioCommand struct {
	ProtocolClient *mcp.Client
	PackageSource  string
	PackageRoot    string
	Command        string
	Args           []string
	DataDir        string
	CWD            string
	Env            map[string]string
}
type stdioPipe struct {
	client   *Client
	id       string
	reader   *io.PipeReader
	writer   *io.PipeWriter
	once     sync.Once
	closeErr error
	openErr  error
	writeMu  sync.Mutex
	scanner  *bufio.Scanner
	pending  []byte
	ready    chan struct{}
	done     chan struct{}
}

func (p *stdioPipe) Read(data []byte) (int, error) {
	for len(p.pending) == 0 {
		if !p.scanner.Scan() {
			if err := p.scanner.Err(); err != nil {
				go p.Close()
				return 0, errors.New("插件输出超过上限或连接已关闭")
			}
			return 0, io.EOF
		}
		line := p.scanner.Bytes()
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		if !json.Valid(line) {
			go p.Close()
			return 0, errors.New("插件输出不是有效的 MCP 消息")
		}
		p.pending = append(append([]byte(nil), line...), '\n')
	}
	n := copy(data, p.pending)
	p.pending = p.pending[n:]
	return n, nil
}
func (p *stdioPipe) Write(data []byte) (int, error) {
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	select {
	case <-p.ready:
	case <-p.done:
		return 0, errors.New("插件进程已退出")
	case <-ctx.Done():
		return 0, ctx.Err()
	}
	for offset := 0; offset < len(data); {
		end := offset + (512 << 10)
		if end > len(data) {
			end = len(data)
		}
		reply, err := p.client.Call(ctx, "mcp-write-"+newID(), daemonrpc.MethodMCPWrite, daemonrpc.MCPWriteParams{ID: p.id, Data: base64.StdEncoding.EncodeToString(data[offset:end])}, nil)
		if err == nil && !reply.GetMcpStdioWrite().GetWritten() {
			err = errors.New("插件未确认输入")
		}
		if err != nil {
			p.Close()
			return offset, err
		}
		offset = end
	}
	return len(data), nil
}
func (p *stdioPipe) Close() error {
	p.once.Do(func() {
		_ = p.reader.Close()
		_ = p.writer.Close()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		select {
		case <-p.done:
			if errors.Is(p.openErr, ErrDisconnected) {
				p.closeErr = p.openErr
			}
			_ = p.client.Close()
			return
		case <-p.ready:
		case <-ctx.Done():
			p.closeErr = ctx.Err()
			_ = p.client.Close()
			return
		}
		reply, err := p.client.Call(ctx, "mcp-close-"+newID(), daemonrpc.MethodMCPClose, daemonrpc.MCPWriteParams{ID: p.id}, nil)
		p.closeErr = err
		if err == nil && !reply.GetMcpStdioClose().GetClosed() {
			p.closeErr = errors.New("插件进程未确认停止")
		}
		_ = p.client.Close()
	})
	return p.closeErr
}

// OpenSandboxStdio owns the sandbox process and its protocol connection.
// A dedicated daemon channel makes disconnect cleanup deterministic and
// leaves ordinary commands and other plugins untouched.
func OpenSandboxStdio(ctx context.Context, binding MCPBinding, command StdioCommand) (io.ReadWriteCloser, error) {
	client, err := binding.dial(ctx)
	if err != nil {
		return nil, err
	}
	archive := ""
	if command.PackageSource != "" {
		archive, err = prepareMCPPackage(ctx, client, command.PackageSource, command.PackageRoot)
		if err != nil {
			client.Close()
			return nil, err
		}
	}
	reader, writer := io.Pipe()
	pipe := &stdioPipe{client: client, id: newID(), reader: reader, writer: writer, ready: make(chan struct{}), done: make(chan struct{})}
	pipe.scanner = bufio.NewScanner(reader)
	pipe.scanner.Buffer(make([]byte, 32<<10), (4<<20)+1)
	go func() {
		defer close(pipe.done)
		var readyOnce sync.Once
		reply, err := client.Call(context.Background(), "mcp-open-"+pipe.id, daemonrpc.MethodMCPOpen, daemonrpc.MCPOpenParams{Archive: archive, PackageRoot: command.PackageRoot, ID: pipe.id, Command: command.Command, Args: command.Args, CWD: command.CWD, DataDir: command.DataDir, Env: command.Env}, func(data []byte) {
			if data == nil {
				readyOnce.Do(func() { close(pipe.ready) })
				return
			}
			_, _ = writer.Write(data)
		})
		if err == nil && !reply.GetMcpStdioOpen().GetClosed() {
			err = errors.New("插件进程未确认停止")
		}
		pipe.openErr = err
		if err == nil {
			err = io.EOF
		}
		_ = writer.CloseWithError(err)
	}()
	return pipe, nil
}

func ConnectSandboxMCP(ctx context.Context, binding MCPBinding, command StdioCommand) (*mcp.ClientSession, error) {
	pipe, err := OpenSandboxStdio(ctx, binding, command)
	if err != nil {
		return nil, err
	}
	protocolClient := command.ProtocolClient
	if protocolClient == nil {
		protocolClient = mcp.NewClient(&mcp.Implementation{Name: "blade-agent", Version: "1"}, nil)
	}
	session, err := protocolClient.Connect(ctx, &mcp.IOTransport{Reader: pipe, Writer: pipe}, nil)
	if err != nil {
		pipe.Close()
		return nil, errors.New("插件启动失败，请检查插件和运行环境")
	}
	return session, nil
}
