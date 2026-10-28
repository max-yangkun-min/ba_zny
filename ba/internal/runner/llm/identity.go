package llm

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"strings"
)

// CallIdentity is runtime attribution, separate from credentials and provider
// configuration. It stays in memory and is inherited by child/model calls.
type CallIdentity struct {
	SessionID      string `json:"session_id"`
	UserID         string `json:"user_id"`
	RunID          string `json:"chat_run_id"`
	RequestID      string `json:"client_request_id,omitempty"`
	LoopName       string `json:"loop_name"`
	ParentLoopName string `json:"parent_loop_name,omitempty"`
	Source         string `json:"source"`
	CallRole       string `json:"call_role"`
}

type callIdentityKey struct{}

func WithCallIdentity(ctx context.Context, identity CallIdentity) context.Context {
	if identity.LoopName == "" {
		identity.LoopName = "root"
	}
	if identity.CallRole == "" {
		identity.CallRole = "main"
	}
	if identity.Source == "" {
		identity.Source = "ui"
	}
	return context.WithValue(ctx, callIdentityKey{}, identity)
}

func CallIdentityFromContext(ctx context.Context) CallIdentity {
	identity, _ := ctx.Value(callIdentityKey{}).(CallIdentity)
	return identity
}

func evalAgentID(loop string) string {
	if loop == "" || loop == "root" {
		return "main"
	}
	return loop
}

func providerHeaders(ctx context.Context, configured map[string]string) map[string]string {
	identity := CallIdentityFromContext(ctx)
	sessionID := identity.SessionID
	if sessionID == "" {
		for _, target := range []string{"x-session-id", "x-trace-session-id"} {
			for key, value := range configured {
				if strings.EqualFold(key, target) && strings.TrimSpace(value) != "" {
					sessionID = strings.TrimSpace(value)
					break
				}
			}
			if sessionID != "" {
				break
			}
		}
	}
	runtime := map[string]string{}
	if identity.SessionID != "" {
		runtime["x-eval-session-id"] = identity.SessionID
		runtime["x-eval-agent-id"] = evalAgentID(identity.LoopName)
		runtime["x-eval-agent-name"] = "blade_agent"
		runtime["x-eval-agent-kind"] = "main"
		runtime["x-eval-call-role"] = identity.CallRole
		runtime["x-eval-parent-agent-id"] = ""
		if identity.LoopName != "" && identity.LoopName != "root" {
			runtime["x-eval-agent-kind"] = "fork"
		}
		if identity.ParentLoopName != "" {
			runtime["x-eval-parent-agent-id"] = evalAgentID(identity.ParentLoopName)
		}
		if identity.UserID != "" {
			runtime["x-user-id"] = identity.UserID
		}
	}
	if sessionID != "" {
		runtime["x-client-request-id"] = randomRequestID()
		runtime["session_id"], runtime["x-session-affinity"], runtime["x-session-id"] = sessionID, sessionID, sessionID
	}
	result := make(map[string]string, len(configured)+len(runtime))
	for key, value := range configured {
		lower := strings.ToLower(key)
		if _, owned := runtime[lower]; owned || strings.HasPrefix(lower, "x-trace-") {
			continue
		}
		result[key] = value
	}
	for key, value := range runtime {
		if value != "" {
			result[key] = value
		}
	}
	return result
}

func randomRequestID() string {
	var id [16]byte
	_, _ = rand.Read(id[:])
	id[6], id[8] = (id[6]&0x0f)|0x40, (id[8]&0x3f)|0x80
	return hex.EncodeToString(id[:])
}
