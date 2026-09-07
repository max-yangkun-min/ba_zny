package server

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
)

// resolveSessionWorkspacePath mirrors SessionManager.workspace_display_path
// and then translates its runtime-visible path into the host namespace used by
// the Go file handlers.  The order is part of the storage contract:
// execution workspace, persisted session workspace, project workspace, and
// finally the normal per-session default.
//
// A daemon/native binding is deliberately not resolved here. The stage-1 Go
// cut-over has no daemon RPC adapter yet; daemonAwareHandler rejects those
// routes before this resolver can treat a remote /root path as local disk.
func resolveSessionWorkspacePath(
	ctx context.Context,
	root string,
	reader *sessions.Reader,
	sessionID string,
) (string, error) {
	return resolveSessionWorkspacePathWithResolver(ctx, root, reader, sessionID, nil, false)
}

func resolveSessionWorkspacePathWithResolver(
	ctx context.Context,
	root string,
	reader *sessions.Reader,
	sessionID string,
	ownerResolver sessions.UserIDResolver,
	productionOnly bool,
) (string, error) {
	if reader == nil || strings.TrimSpace(root) == "" || validSessionID(sessionID) == "" {
		return "", workspace.ErrSessionMissing
	}
	session, err := reader.Get(ctx, sessionID)
	if err != nil || session == nil {
		return "", workspace.ErrSessionMissing
	}
	runtime, runtimeErr := reader.GetRuntime(ctx, sessionID)
	if runtimeErr != nil {
		// Runtime routing metadata is authoritative.  A transient database or
		// malformed-row error must not make this resolver guess the conventional
		// local workspace, which could belong to a different runtime/user.
		return "", ErrDaemonLookupUnavailable
	}
	if runtime != nil && daemonBackedRuntime(runtime.RuntimeType) {
		// The stage-1 cut-over has no daemon RPC adapter yet.  Reject every
		// daemon row, including partially-written rows without daemon_id, rather
		// than treating the missing binding as proof that the session is local.
		return "", workspace.ErrSessionMissing
	}

	// Select exactly one non-empty source before mapping it. If the selected
	// authoritative path is unavailable, do not silently fall through to an
	// older path: that would make a stale execution/session binding access a
	// different user's project directory.
	var runtimePath string
	if runtimePath, err = reader.ExecutionWorkspace(ctx, sessionID); err != nil {
		return "", err
	}
	if strings.TrimSpace(runtimePath) == "" && session.WorkspacePath != nil {
		runtimePath = strings.TrimSpace(*session.WorkspacePath)
	}
	if strings.TrimSpace(runtimePath) == "" {
		if runtimePath, err = reader.ProjectRootWorkspace(ctx, sessionID); err != nil {
			return "", err
		}
	}

	selected := *session
	if strings.TrimSpace(runtimePath) != "" {
		selected.WorkspacePath = stringPointer(strings.TrimSpace(runtimePath))
	}
	// Ownerless rows predate the unified user-home mount.  Preserve their
	// historical per-session workspace even when the production owner resolver
	// is installed; there is no authenticated subject to translate and the
	// write handlers rely on this path being creatable when it does not exist.
	if strings.TrimSpace(runtimePath) == "" &&
		(selected.UserID == nil || strings.TrimSpace(*selected.UserID) == "") {
		return filepath.Join(root, sessionID, "workspace"), nil
	}
	if ownerResolver != nil && workspacePathUsesUserHome(selected.WorkspacePath) {
		mappedPath, ok, mapErr := sessions.ResolveSessionWorkspaceWithResolver(
			ctx, root, selected, ownerResolver, productionOnly,
		)
		if mapErr != nil {
			// Blade OS is the authority for the persistent /root mount.  A
			// lookup failure must not fall back to the OAuth subject or a local
			// guessed directory.
			return "", fmt.Errorf("%w: resolve session user home: %v", workspace.ErrUserHomeMissing, mapErr)
		}
		if ok {
			return mappedPath, nil
		}
		return "", workspace.ErrSessionMissing
	}
	if mapped, ok := sessions.ResolveSessionWorkspace(root, selected); ok {
		return mapped, nil
	}
	return "", workspace.ErrSessionMissing
}

func workspacePathUsesUserHome(path *string) bool {
	if path == nil {
		return true
	}
	value := strings.TrimSpace(*path)
	return value == "" || value == "/root" || strings.HasPrefix(value, "/root/")
}

func stringPointer(value string) *string { return &value }
