package execution

import "strings"

// Match the previous command runner's retained stdout/stderr prefix. The
// execution owner also receives this limit, but the receiving side enforces it
// independently so an old or faulty peer cannot grow a tool's buffer forever.
const maxCommandOutputBytes = 100 * 1024

type commandOutput struct {
	emit      func([]byte)
	written   int
	truncated bool
}

func (o *commandOutput) write(data []byte) {
	remaining := maxCommandOutputBytes - o.written
	if len(data) > remaining {
		o.truncated = true
		data = data[:remaining]
	}
	o.written += len(data)
	if len(data) > 0 && o.emit != nil {
		o.emit(data)
	}
}

func (o *commandOutput) finish(result CommandResult) CommandResult {
	if len(result.Output) > maxCommandOutputBytes {
		// Do not retain the backing storage of an oversized terminal response.
		result.Output = strings.Clone(result.Output[:maxCommandOutputBytes])
		result.Truncated = true
	}
	result.Truncated = result.Truncated || o.truncated
	return result
}
