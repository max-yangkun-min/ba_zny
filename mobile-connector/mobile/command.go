package mobile

// 命令通道（沙盒 remote-adb → 手机 App 代理执行）。
//
// 命令流与 adbd 流共用 smux 会话，靠首个字节的 magic 区分（与沙盒侧 hub.CommandMagic
// 一致）。手机侧 AcceptStream 后 peek 一个字节：等于 magic 走命令分发，否则按 adbd 流桥接。
//
// 命令的真正执行逻辑在 Kotlin 层（libadb / Shizuku 都是 JVM 库）：Go 只当管道，收到命令
// 后通过 CommandHandler 回调 Kotlin，Kotlin 执行完返回结果，Go 写回流。

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
)

// commandMagic 与沙盒侧 hub.CommandMagic 对齐。
const commandMagic byte = 0x01

// commandRequest 与沙盒侧 hub.Command 对应。
type commandRequest struct {
	Op     string         `json:"op"`
	Serial string         `json:"serial"`
	Args   map[string]any `json:"args,omitempty"`
}

// commandResult 与沙盒侧 hub.CommandResult 对应。
type commandResult struct {
	OK       bool   `json:"ok"`
	Stdout   string `json:"stdout,omitempty"`
	Stderr   string `json:"stderr,omitempty"`
	ExitCode int    `json:"exit_code"`
	Error    string `json:"error,omitempty"`
}

// CommandHandler 由 Kotlin 实现，执行真正的 adb 操作（libadb / Shizuku）。
//
// gomobile 会为这个 interface 生成 Kotlin 侧的对应接口；Kotlin 实现后通过
// SetCommandHandler 注入。Execute 同步阻塞到命令执行完成，argJSON / 返回的
// resultJSON 都用 JSON 字符串承载，绕开 gomobile 对复杂类型的限制。
type CommandHandler interface {
	// Execute 执行一条命令。argJSON 是 {"argv":[...]} 之类的参数 JSON；返回结果 JSON。
	Execute(op, serial, argJSON string) string
}

// commandHandler 是 Kotlin 注入的执行器。nil 表示未注入，命令回退到 not_supported。
var commandHandler CommandHandler

// SetCommandHandler 由 Kotlin 层在启动时注入命令执行器。
func SetCommandHandler(handler CommandHandler) {
	commandHandler = handler
}

// peekCommandType 读一个字节判断流类型，并把读到的内容以 reader 形式返回，
// 保证 adbd 流不丢字节。
func peekCommandType(r io.Reader) (isCommand bool, rest io.Reader, err error) {
	br, ok := r.(*bufio.Reader)
	if !ok {
		br = bufio.NewReader(r)
	}
	first, err := br.Peek(1)
	if err != nil {
		return false, nil, err
	}
	if first[0] == commandMagic {
		// 丢弃 magic，剩余 JSON 留给分发。
		if _, err := br.ReadByte(); err != nil {
			return false, nil, err
		}
		return true, br, nil
	}
	// 非命令流：不消费任何字节，整个 bufio reader 就是 adbd 流的原始内容。
	return false, br, nil
}

// dispatchCommand 读一条命令，回调 Kotlin 执行，写回结果。
func dispatchCommand(r io.Reader, w io.Writer) {
	result := commandResult{OK: true, ExitCode: 0}
	dec := json.NewDecoder(r)
	var req commandRequest
	if err := dec.Decode(&req); err != nil {
		result = commandResult{OK: false, Error: "bad command: " + err.Error()}
		writeCommandResult(w, result)
		return
	}

	// 无 Kotlin 执行器时，明确报未就绪，而不是静默失败。
	handler := commandHandler
	if handler == nil {
		result = commandResult{
			OK:     false,
			Error:  "transport_unavailable",
			Stderr: "remote-adb: error: phone executor not ready\n",
		}
		writeCommandResult(w, result)
		return
	}

	argJSON := "{}"
	if req.Args != nil {
		if b, err := json.Marshal(req.Args); err == nil {
			argJSON = string(b)
		}
	}
	raw := handler.Execute(req.Op, req.Serial, argJSON)
	if raw == "" {
		result = commandResult{
			OK:     false,
			Error:  "exec_failed",
			Stderr: "remote-adb: error: empty result from executor\n",
		}
	} else if err := json.Unmarshal([]byte(raw), &result); err != nil {
		result = commandResult{
			OK:     false,
			Error:  "exec_failed",
			Stderr: "remote-adb: error: bad result from executor: " + err.Error() + "\n",
		}
	}
	writeCommandResult(w, result)
}

func writeCommandResult(w io.Writer, result commandResult) {
	payload, _ := json.Marshal(result)
	_, _ = w.Write(append(payload, '\n'))
}

// currentSerial 返回本机 serial（ro.serialno），由 Kotlin 层经 SetDeviceInfo 注入。
func currentSerial() string {
	mu.Lock()
	defer mu.Unlock()
	if deviceSerial != "" {
		return deviceSerial
	}
	return "unknown"
}

var _ = fmt.Sprintf // 占位：后续 remove 若不再用 fmt 时去掉
