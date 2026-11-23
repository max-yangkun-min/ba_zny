package daemonrpc

// Requests are newline delimited; replies have a four-byte big-endian length.
// Generic payloads let senders use typed values and receivers retain raw JSON.
type TCPRequest[T any] struct {
	ID     string `json:"id"`
	Method string `json:"method"`
	Params T      `json:"params"`
	Token  string `json:"token"`
}

type TCPFrame[T any] struct {
	ID     string `json:"id"`
	Type   string `json:"type"`
	OK     *bool  `json:"ok,omitempty"`
	Result T      `json:"result,omitempty"`
	Error  string `json:"error,omitempty"`
	Code   string `json:"code,omitempty"`
	Data   string `json:"data_base64,omitempty"`
}

// WSRequest calls a method on the daemon's outbound WebSocket connection.
type WSRequest[T any] struct {
	ID     string `json:"id"`
	Method string `json:"method"`
	Params T      `json:"params"`
}
