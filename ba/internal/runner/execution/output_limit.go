package execution

import "strings"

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
		result.Output = strings.Clone(result.Output[:maxCommandOutputBytes])
		result.Truncated = true
	}
	result.Truncated = result.Truncated || o.truncated
	return result
}
