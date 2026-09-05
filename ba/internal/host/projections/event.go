package projections

import "time"

// Event is the small, transport-independent event shape consumed by the
// projection reducer.  The Go server adapters can translate their transport
// event into this type without making the projection package depend on
// Socket.IO or the runtime loop.
type Event struct {
	Type      string
	Payload   map[string]any
	Timestamp time.Time
	SessionID string
	// TimestampHasZone lets transport adapters preserve the distinction between
	// an explicitly aware timestamp and a naive wall-clock timestamp. Go's
	// time.Time alone cannot reliably retain that distinction after parsing a
	// value whose offset is omitted (both values may use UTC internally).
	// A nil value keeps the historical inference based on the time location.
	TimestampHasZone *bool
}

// RuntimeEvent is kept as a descriptive alias for callers that already use
// the runtime terminology.
type RuntimeEvent = Event

// ProjectionEventResult is intentionally open: ordinary events return a
// TurnProjection or PatchEnvelope, while a future special-event adapter may
// return a slice of either.  Keeping this boundary open avoids coupling the
// reducer to a transport envelope.
type ProjectionEventResult any

// ProjectionEventPayload is the union carried by a projection event.
type ProjectionEventPayload any
