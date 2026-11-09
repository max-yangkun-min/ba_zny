package mobile

import (
	"bytes"
	"encoding/json"
	"testing"
)

type fakeHandler struct {
	op      string
	serial  string
	argJSON string
	result  string
	called  bool
}

func (f *fakeHandler) Execute(op, serial, argJSON string) string {
	f.called = true
	f.op = op
	f.serial = serial
	f.argJSON = argJSON
	return f.result
}

// 验证命令流 magic 区分 + 回调 Kotlin 执行器。
func TestCommandMagicPeek(t *testing.T) {
	// 注入一个返回固定结果的 handler。
	handler := &fakeHandler{result: `{"ok":true,"stdout":"hello\n","exit_code":0}`}
	old := commandHandler
	commandHandler = handler
	defer func() { commandHandler = old }()

	var payload bytes.Buffer
	payload.WriteByte(commandMagic)
	body, _ := json.Marshal(commandRequest{Op: "shell", Serial: "abc", Args: map[string]any{"argv": []any{"echo", "hi"}}})
	payload.Write(append(body, '\n'))

	isCmd, rest, err := peekCommandType(&payload)
	if err != nil {
		t.Fatalf("peekCommandType: %v", err)
	}
	if !isCmd {
		t.Fatal("expected command stream, got adbd")
	}
	var out bytes.Buffer
	dispatchCommand(rest, &out)

	if !handler.called {
		t.Fatal("handler should have been called")
	}
	if handler.op != "shell" || handler.serial != "abc" {
		t.Fatalf("handler got op=%q serial=%q", handler.op, handler.serial)
	}
	var result commandResult
	if err := json.Unmarshal(out.Bytes(), &result); err != nil {
		t.Fatalf("unmarshal result: %v", err)
	}
	if !result.OK || result.Stdout != "hello\n" {
		t.Fatalf("unexpected result: OK=%v stdout=%q", result.OK, result.Stdout)
	}
}

func TestCommandMagicAdbdPassthrough(t *testing.T) {
	// 非命令流（无 magic）应原样恢复到 reader，被当作 adbd 流。
	var payload bytes.Buffer
	payload.Write([]byte{0x02, 'C', 'N', 'X', 'N'})

	isCmd, rest, err := peekCommandType(&payload)
	if err != nil {
		t.Fatalf("peekCommandType: %v", err)
	}
	if isCmd {
		t.Fatal("expected adbd stream, got command")
	}
	buf := make([]byte, 5)
	if _, err := rest.Read(buf); err != nil {
		t.Fatalf("read passthrough: %v", err)
	}
	if !bytes.Equal(buf, []byte{0x02, 'C', 'N', 'X', 'N'}) {
		t.Fatalf("passthrough bytes mangled: %v", buf)
	}
}

func TestDispatchWithoutHandler(t *testing.T) {
	// 未注入 handler 时应返回 transport_unavailable，而不是 panic。
	old := commandHandler
	commandHandler = nil
	defer func() { commandHandler = old }()

	var in bytes.Buffer
	in.WriteByte(commandMagic)
	body, _ := json.Marshal(commandRequest{Op: "shell", Serial: "abc"})
	in.Write(append(body, '\n'))

	isCmd, rest, err := peekCommandType(&in)
	if err != nil {
		t.Fatalf("peekCommandType: %v", err)
	}
	if !isCmd {
		t.Fatal("expected command stream, got adbd")
	}
	var out bytes.Buffer
	dispatchCommand(rest, &out)

	var result commandResult
	if err := json.Unmarshal(out.Bytes(), &result); err != nil {
		t.Fatalf("unmarshal result: %v", err)
	}
	if result.OK || result.Error != "transport_unavailable" {
		t.Fatalf("expected transport_unavailable, got OK=%v error=%q", result.OK, result.Error)
	}
}
