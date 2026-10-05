// Package pluginhost owns hosted processes, not user sessions or database access.
package pluginhost

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"net/http"
	"strings"
)

const GatewayAddress = "http://host.docker.internal:18224"
const HostAddress = "http://127.0.0.1:18225"

type Desired struct {
	Key         string                                 `json:"key"`
	Plugin      string                                 `json:"plugin"`
	Digest      string                                 `json:"digest"`
	Revision    string                                 `json:"revision"`
	ArchiveSHA  string                                 `json:"archive_sha"`
	Environment map[string]string                      `json:"environment"`
	Reason      string                                 `json:"reason,omitempty"`
	Servers     map[string]sessionmcp.ServerDefinition `json:"servers"`
}
type Status struct {
	Key        string   `json:"key"`
	Digest     string   `json:"digest"`
	Revision   string   `json:"revision"`
	Generation string   `json:"generation"`
	State      string   `json:"state"`
	Reason     string   `json:"reason"`
	Restarts   int      `json:"restarts"`
	Recent     []string `json:"recent"`
}

func Key(org, plugin string) string {
	b := sha256.Sum256([]byte(org + "\x00" + plugin))
	return hex.EncodeToString(b[:])
}
func Fingerprint(d Desired) string {
	raw, _ := json.Marshal(d)
	h := sha256.Sum256(raw)
	return hex.EncodeToString(h[:])
}
func Authorized(r *http.Request, token string) bool {
	return token != "" && subtle.ConstantTimeCompare([]byte(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")), []byte(token)) == 1
}
