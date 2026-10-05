package daemon

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"syscall"

	textunicode "golang.org/x/text/encoding/unicode"

	"github.com/blade-hq/blade-agent/daemonrpc"
)

// This operation returns the Read tool's bounded display page, never the
// source file. Binary reads and attachment reads retain read_file.
type textReadParams = daemonrpc.TextReadParams

type textReadResult = daemonrpc.TextPage

func (s *Server) readTextRequest(params json.RawMessage) response {
	var p textReadParams
	if err := json.Unmarshal(params, &p); err != nil || p.Offset < 0 || p.Limit < 1 {
		return response{OK: false, Code: "bad_params", Error: "read_text requires a nonnegative offset and positive limit"}
	}
	path, err := s.resolveFilePath(p.Path, p.Root, true, p.AgentAccess)
	if err != nil {
		return errorResponse(err)
	}
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return errorResponse(err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return errorResponse(err)
	}
	if !info.Mode().IsRegular() {
		return errorResponse(fmt.Errorf("text reads require a regular file"))
	}
	result, err := readTextPage(file, p.Offset, p.Limit)
	if err != nil {
		return errorResponse(err)
	}
	return response{OK: true, Result: result}
}

func readTextPage(source io.Reader, offset, limit int) (textReadResult, error) {
	return daemonrpc.ReadTextPage(textunicode.UTF8.NewDecoder().Reader(source), offset, limit)
}
