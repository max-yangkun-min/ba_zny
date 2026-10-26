package hub

// WebSocket message framing for the tunnel.
//
// The production path is WebSocket: the phone dials the backend, and the backend
// forwards the byte stream to this process inside the sandbox. WebSocket
// delivers messages, not a stream, while smux wants a stream, so every binary
// message carries one kind byte:
//
//	kind 0 = smux data, payload is smux frame bytes (verbatim)
//	kind 1 = keepalive, no payload; dropped before reaching smux
//
// Everything below is deliberately tiny: the backend never has to understand
// smux, it only forwards messages.

const (
	// FrameData carries smux bytes.
	FrameData byte = 0
	// FrameKeepAlive keeps an idle tunnel from being reaped by proxies.
	FrameKeepAlive byte = 1
)

// EncodeFrame wraps payload for one WebSocket binary message.
func EncodeFrame(kind byte, payload []byte) []byte {
	out := make([]byte, 0, len(payload)+1)
	out = append(out, kind)
	return append(out, payload...)
}

// DecodeFrame splits one WebSocket binary message into kind and payload.
//
// An empty message is not an error the caller should surface: proxies sometimes
// send zero-length keepalives of their own. It is reported as a keepalive so the
// stream reader can simply skip it.
func DecodeFrame(message []byte) (byte, []byte) {
	if len(message) == 0 {
		return FrameKeepAlive, nil
	}
	return message[0], message[1:]
}
