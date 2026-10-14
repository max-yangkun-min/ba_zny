package sessionmcp

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// Catalog identity depends on the installed package, not configuration revisions.
// Keep definitions outside the immutable package and user-writable projections.
func (s *Store) catalogPath(id Identity, admitted Admission) string {
	owner := sha256.Sum256([]byte(id.UserID))
	version := sha256.Sum256([]byte(admitted.ID + "\x00" + admitted.Digest))
	return filepath.Join(s.Workspace, ".plugin-tool-catalog", hex.EncodeToString(owner[:]), hex.EncodeToString(version[:])+".json")
}

func (s *Store) readCatalog(id Identity, admitted Admission) ([]*mcp.Tool, error) {
	path := s.catalogPath(id, admitted)
	root, err := os.OpenRoot(filepath.Dir(path))
	if err != nil {
		return nil, err
	}
	defer root.Close()
	var tools []*mcp.Tool
	if err := readPackageJSON(root, filepath.Base(path), &tools); err != nil {
		return nil, err
	}
	if tools == nil {
		tools = []*mcp.Tool{}
	}
	return tools, nil
}

// CachedTools never starts a stdio process, even if a directory is missing.
func (s *Store) CachedTools(ctx context.Context, id Identity, source string) ([]*mcp.Tool, bool, error) {
	if !strings.HasPrefix(source, "plugin:") || !strings.Contains(source, "/") {
		return nil, false, nil
	}
	admitted, err := s.Admit(ctx, id, source, CatalogPurpose)
	if err != nil {
		return nil, false, err
	}
	if admitted.Transport != "stdio" {
		return nil, false, nil
	}
	tools, err := s.readCatalog(id, admitted)
	if errors.Is(err, os.ErrNotExist) {
		return nil, true, nil
	}
	if err != nil {
		return nil, true, err
	}
	visible := []*mcp.Tool{}
	for _, tool := range tools {
		if tool != nil && visibleTool(admitted, tool.Name) && toolVisibleTo(tool, AgentPurpose) {
			visible = append(visible, tool)
		}
	}
	return visible, true, nil
}

// PreparePluginCatalog is called by explicit package installation/preparation.
// Discovery uses no user configuration, and cannot dispatch business tools.
func (d *Dispatcher) PreparePluginCatalog(ctx context.Context, id Identity, plugin string) error {
	store, ok := d.authority.(*Store)
	if !ok || !validPackageName(plugin) {
		return errors.New("插件工具目录暂不可用")
	}
	// Account catalogs survive session deletion and are reusable in other sessions.
	id.SessionID = "user:" + id.UserID
	org, installed, err := store.owner(ctx, id)
	if err != nil {
		return err
	}
	if !slices.Contains(installed, plugin) {
		return errors.New("插件不在安装列表中")
	}
	sources, err := store.pluginSources(ctx, id, plugin, org, CatalogPurpose)
	if err != nil {
		return err
	}
	for _, admitted := range sources {
		if admitted.Transport != "stdio" {
			continue
		}
		if _, err := store.readCatalog(id, admitted); err == nil {
			continue
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
		connection, err := d.acquire(ctx, id, admitted, 120*time.Second)
		if err != nil {
			return err
		}
		tools, err := listToolsWithMeta(ctx, connection.session, invocationMeta(id, admitted))
		d.release(id, admitted, connection, true)
		if err != nil {
			return err
		}
		for _, tool := range tools {
			redactToolDefinition(tool, admitted.Sensitive)
		}
		raw, err := json.Marshal(tools)
		if err != nil {
			return err
		}
		if len(raw) > 512<<10 {
			return errors.New("插件工具目录超过上限")
		}
		path := store.catalogPath(id, admitted)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			return err
		}
		file, err := os.CreateTemp(filepath.Dir(path), ".catalog-")
		if err != nil {
			return err
		}
		name := file.Name()
		_, writeErr := file.Write(raw)
		closeErr := file.Close()
		if writeErr == nil {
			writeErr = closeErr
		}
		if writeErr == nil {
			writeErr = os.Rename(name, path)
		}
		_ = os.Remove(name)
		if writeErr != nil {
			return writeErr
		}
	}
	return nil
}
