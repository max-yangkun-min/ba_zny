package server

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
)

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
	if strings.TrimSpace(runtimePath) == "" &&
		(selected.UserID == nil || strings.TrimSpace(*selected.UserID) == "") {
		return filepath.Join(root, sessionID, "workspace"), nil
	}
	if ownerResolver != nil && workspacePathUsesUserHome(selected.WorkspacePath) {
		mappedPath, ok, mapErr := sessions.ResolveSessionWorkspaceWithResolver(
			ctx, root, selected, ownerResolver, productionOnly,
		)
		if mapErr != nil {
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
