package sandboxmetrics

import (
	"crypto/sha256"
	"encoding/hex"
	"time"
)

type Sample struct {
	LimitKnown bool      `json:"memory_limit_known"`
	ID         string    `json:"id"`
	State      string    `json:"state"`
	SampledAt  time.Time `json:"sampled_at"`
	CPU        *float64  `json:"cpu_cores"`
	Memory     *uint64   `json:"memory_bytes"`
	Limit      *uint64   `json:"memory_limit_bytes"`
	Read       *float64  `json:"read_bytes_s"`
	Write      *float64  `json:"write_bytes_s"`
	Stale      bool      `json:"stale"`
	Sessions   int       `json:"sessions"`
}

type Container struct {
	ID         string
	UserID     string
	SessionID  string
	Persistent bool
	Sample     Sample
}

func Opaque(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:12])
}
