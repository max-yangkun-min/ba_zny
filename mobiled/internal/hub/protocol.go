package hub

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
)

// Hello is the one and only handshake message.
//
// The phone dials out (directly over TCP in development, through the backend's
// WebSocket entry in production), then sends this line before any payload bytes.
// It carries the service token and the phone's stable identity so a stray
// connection cannot claim a device slot, and so a reconnect lands in the same
// slot as before.
type Hello struct {
	Secret         string `json:"secret"`
	Serial         string `json:"serial"` // ro.serialno: the slot key
	Name           string `json:"name,omitempty"`
	Model          string `json:"model,omitempty"`
	AndroidVersion string `json:"android_version,omitempty"`
}

// reply is the hub's single response to hello.
type reply struct {
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
}

// SendHello writes the handshake and waits for the hub's verdict.
//
// The reader is returned to the caller for the payload afterwards: bufio may
// have buffered bytes past the newline, and discarding them would corrupt the
// smux stream.
func SendHello(conn net.Conn, br *bufio.Reader, h Hello) error {
	payload, err := json.Marshal(h)
	if err != nil {
		return err
	}
	if _, err := conn.Write(append(payload, '\n')); err != nil {
		return fmt.Errorf("write hello: %w", err)
	}
	line, err := br.ReadBytes('\n')
	if err != nil {
		return fmt.Errorf("read reply: %w", err)
	}
	var rep reply
	if err := json.Unmarshal(line, &rep); err != nil {
		return fmt.Errorf("parse reply %q: %w", line, err)
	}
	if !rep.OK {
		return fmt.Errorf("hub rejected: %s", rep.Error)
	}
	return nil
}

// readHello reads and parses the agent's handshake on the hub side.
func readHello(br *bufio.Reader) (Hello, error) {
	line, err := br.ReadBytes('\n')
	if err != nil {
		return Hello{}, fmt.Errorf("read hello: %w", err)
	}
	var h Hello
	if err := json.Unmarshal(line, &h); err != nil {
		return Hello{}, fmt.Errorf("parse hello %q: %w", line, err)
	}
	return h, nil
}

// writeReply sends the hub's verdict.
func writeReply(conn io.Writer, ok bool, msg string) error {
	payload, err := json.Marshal(reply{OK: ok, Error: msg})
	if err != nil {
		return err
	}
	_, err = conn.Write(append(payload, '\n'))
	return err
}
