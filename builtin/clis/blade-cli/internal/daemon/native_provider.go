package daemon

import (
	"fmt"
	"strings"
)

// nativeSession is the daemon-side contract shared by all interactive agent
// providers. Provider implementations own their wire protocol; the daemon
// only owns session identity, lifecycle, and normalized event delivery.
type nativeSession interface {
	ProviderID() string
	RuntimeID() string
	Initialize(threadID, cwd string) error
	Chat(message string, approvalPolicy string, writableRoots []string) error
	Respond(requestID int, result any, rpcError any) error
	Cancel() error
	ThreadID() string
	ThreadIDAuthoritative() bool
}

type nativeProvider interface {
	ID() string
	DisplayName() string
	Protocol() string
	Start(sessionID, runtimeID, cwd, userHome string, sink func(any)) (nativeSession, error)
}

type codexNativeProvider struct{}

func (codexNativeProvider) ID() string          { return "codex" }
func (codexNativeProvider) DisplayName() string { return "Codex" }
func (codexNativeProvider) Protocol() string    { return "codex-app-server" }
func (codexNativeProvider) Start(sessionID, runtimeID, cwd, userHome string, sink func(any)) (nativeSession, error) {
	sess, err := startNativeCodex(sessionID, runtimeID, cwd, userHome, sink)
	if err != nil {
		return nil, err
	}
	return &codexNativeSession{session: sess, runtimeID: runtimeID}, nil
}

type codexNativeSession struct {
	session   *nativeCodexSession
	runtimeID string
}

func (s *codexNativeSession) ProviderID() string          { return "codex" }
func (s *codexNativeSession) RuntimeID() string           { return s.runtimeID }
func (s *codexNativeSession) ThreadID() string            { return s.session.threadID }
func (s *codexNativeSession) ThreadIDAuthoritative() bool { return true }

func (s *codexNativeSession) Initialize(threadID, cwd string) error {
	if err := initializeNativeCodex(s.session); err != nil {
		return err
	}
	if threadID != "" {
		return resumeNativeCodex(s.session, threadID, cwd)
	}
	return startNativeCodexThread(s.session, cwd)
}

func (s *codexNativeSession) Chat(message, approvalPolicy string, writableRoots []string) error {
	s.session.markTurnActive()
	params := map[string]any{
		"threadId":       s.session.threadID,
		"input":          []map[string]any{{"type": "text", "text": message}},
		"approvalPolicy": nativeApprovalPolicy(approvalPolicy),
		"sandboxPolicy":  nativeSandboxPolicy(writableRoots),
	}
	_, err := s.session.request("turn/start", params)
	if err != nil {
		return fmt.Errorf("codex turn/start: %w", err)
	}
	return nil
}

func (s *codexNativeSession) Respond(requestID int, result any, rpcError any) error {
	return s.session.respond(requestID, result, rpcError)
}

func (s *codexNativeSession) Cancel() error {
	if s.session == nil || s.session.cmd == nil || s.session.cmd.Process == nil {
		return nil
	}
	_ = s.session.stdin.Close()
	if err := s.session.cmd.Process.Kill(); err != nil && !strings.Contains(err.Error(), "process already finished") {
		return err
	}
	return nil
}

func nativeProviderFor(runtimeID string) (nativeProvider, error) {
	providerID := strings.TrimSpace(runtimeID)
	if strings.HasPrefix(providerID, "rt_") {
		providerID = strings.TrimPrefix(providerID, "rt_")
	}
	if provider, ok := nativeProviders[providerID]; ok {
		return provider, nil
	}
	return nil, fmt.Errorf("native provider %q is not implemented", providerID)
}
