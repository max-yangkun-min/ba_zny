package sessionmcp

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
)

type Configuration struct {
	GlobalRevision, PersonalRevision int64
	Env                              map[string]string
	Credentials                      map[string]any
	Status                           string
	Sensitive                        []string
}
type ConfigProvider interface {
	Load(context.Context, string, string, string, string) (Configuration, error)
	Expire(context.Context, string, string, string, int64) error
}
type packageKey struct{ Root, Digest, Plugin string }
type Store struct {
	FallbackEmail   *pluginconfig.EmailService
	BuiltinPackages BuiltinPackages

	ManagedConnectors map[string]ManagedConnector
	packageMu         sync.Mutex
	packages          map[packageKey]*Package
	DB                *sql.DB
	Postgres          bool
	Workspace         string
	Config            ConfigProvider
	Hosted            func(context.Context, string, Admission) Admission
	Connections       *pluginconfig.Store
	Local             *LocalConnectors
}

func (s *Store) bind(n int) string {
	if s.Postgres {
		return fmt.Sprintf("$%d", n)
	}
	return "?"
}

type pendingPluginSelectionKey struct{}

// WithPendingPluginSelection scopes account mention searches to the new conversation
// draft. Installation and configuration checks still run in pluginSources.
func WithPendingPluginSelection(ctx context.Context, plugins []string) context.Context {
	return context.WithValue(ctx, pendingPluginSelectionKey{}, append([]string{}, plugins...))
}

func (s *Store) owner(ctx context.Context, id Identity) (string, []string, error) {
	if id.SessionID == "user:"+id.UserID {
		var org sql.NullString
		if err := s.DB.QueryRowContext(ctx, `SELECT org_id FROM users WHERE id=`+s.bind(1), id.UserID).Scan(&org); err != nil {
			return "", nil, err
		}
		if selected, ok := ctx.Value(pendingPluginSelectionKey{}).([]string); ok {
			return org.String, s.withBuiltinKnowledge(selected), nil
		}
		rows, err := s.DB.QueryContext(ctx, `SELECT plugin_id FROM plugin_installation WHERE org_id=`+s.bind(1)+` AND owner_id=`+s.bind(2), org.String, id.UserID)
		if err != nil {
			return "", nil, err
		}
		defer rows.Close()
		var selected []string
		for rows.Next() {
			var name string
			if err := rows.Scan(&name); err != nil {
				return "", nil, err
			}
			selected = append(selected, name)
		}
		if err := rows.Err(); err != nil {
			return "", nil, err
		}
		if s.Local != nil {
			items, err := s.Local.List(ctx, id.UserID)
			if err != nil {
				return "", nil, err
			}
			for _, item := range items {
				selected = append(selected, item.Name)
			}
		}
		// Account discovery includes bundled packages. Drafts above and persisted
		// conversations below still use their own explicit selection.
		for name := range s.BuiltinPackages {
			if !slices.Contains(selected, name) {
				selected = append(selected, name)
			}
		}
		return org.String, selected, nil
	}
	var owner, org sql.NullString
	var selection sql.NullString
	err := s.DB.QueryRowContext(ctx, `SELECT s.user_id,u.org_id,s.plugin_selection FROM sessions s LEFT JOIN users u ON u.id=s.user_id WHERE s.id=`+s.bind(1), id.SessionID).Scan(&owner, &org, &selection)
	if err != nil || !owner.Valid || owner.String != id.UserID {
		return "", nil, domainError("当前账号无权使用此会话的插件")
	}
	var selected []string
	if selection.Valid && json.Unmarshal([]byte(selection.String), &selected) != nil {
		return "", nil, domainError("会话插件选择不可用")
	}
	return org.String, s.withBuiltinKnowledge(selected), nil
}
func (s *Store) List(ctx context.Context, id Identity) ([]Entry, error) {
	org, selected, err := s.owner(ctx, id)
	if err != nil {
		return nil, err
	}
	entries := []Entry{}
	for _, plugin := range selected {
		if !s.ConnectorAvailable(ctx, plugin) {
			continue
		}
		if IsLocalConnector(plugin) && id.SessionID != "user:"+id.UserID {
			continue // Chat connector visibility follows account connection state.
		}
		sources, err := s.pluginSources(ctx, id, plugin, org, AgentPurpose)
		if err != nil {
			entries = append(entries, Entry{ID: "plugin:" + plugin, Description: plugin, Status: "暂时不可用"})
			continue
		}
		for _, admitted := range sources {
			entries = append(entries, Entry{ID: admitted.ID, Description: admitted.Description, Status: admitted.Status, Entities: admitted.Mentions != nil && admitted.Context != nil && admitted.Mentions.Server == admitted.Server && admitted.Context.Server == admitted.Server, DisplayName: admitted.DisplayName, PublicBinding: admitted.PublicBinding, IsolateDiscoveryFailure: admitted.IsolateDiscoveryFailure})
		}
	}
	if id.SessionID == "user:"+id.UserID {
		return entries, nil
	}
	connectors, err := s.connectedConnectors(ctx, id, org, selected)
	if err != nil {
		return nil, err
	}
	entries = append(entries, connectors...)
	unlock, err := s.lockSessionMCP(id)
	if err != nil {
		return nil, err
	}
	if unlock == nil {
		return entries, nil
	}
	defer unlock()
	sources, err := s.sessionSources(id)
	if err != nil {
		return nil, err
	}
	for _, source := range sources {
		status := "可用"
		if source.Revoked {
			status = "已撤销"
		}
		description := redactText(source.Description, []string{source.Token})
		if description == "" {
			description = source.ID
		}
		entries = append(entries, Entry{ID: "session:" + source.ID, Description: description, Status: status})
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].ID < entries[j].ID })
	return entries, nil
}
func (s *Store) Admit(ctx context.Context, id Identity, source string, purpose Purpose) (Admission, error) {
	// Reuse verified package bytes only within this admission. Account state is
	// queried freshly; no availability or authority is cached across invocations.
	ctx = context.WithValue(ctx, connectorResolutionKey{}, map[connectorResolutionID]LocalConnector{})
	org, selected, err := s.owner(ctx, id)
	if err != nil {
		return Admission{}, err
	}
	if purpose != AgentPurpose && purpose != WebPurpose && purpose != AppWebPurpose && purpose != ResourcePurpose && purpose != AppResourcePurpose && purpose != EntityPurpose && purpose != ConnectionPurpose && purpose != CatalogPurpose {
		return Admission{}, domainError("插件未声明此用途")
	}
	if purpose == EntityPurpose && !strings.HasPrefix(source, "plugin:") {
		return Admission{}, domainError("此来源未声明条目用途")
	}
	if strings.HasPrefix(source, "session:") {
		if purpose == ConnectionPurpose {
			return Admission{}, domainError("此来源不是已安装的连接器")
		}
		unlock, err := s.lockSessionMCP(id)
		if err != nil {
			return Admission{}, err
		}
		if unlock == nil {
			return Admission{}, domainError("此来源未授权或凭据已撤销")
		}
		defer unlock()
		sources, err := s.sessionSources(id)
		if err != nil {
			return Admission{}, err
		}
		for _, item := range sources {
			if "session:"+item.ID == source && !item.Revoked {
				disabled := []string{}
				if purpose == AgentPurpose {
					names, err := s.sessionDisabledTools(ctx, id)
					if err != nil {
						return Admission{}, err
					}
					prefix := "mcp_" + item.ID + ":"
					for _, name := range names {
						if strings.HasPrefix(name, prefix) {
							disabled = append(disabled, strings.TrimPrefix(name, prefix))
						}
					}
				}
				return Admission{ID: source, Server: item.ID, Description: item.Description, Transport: "streamable-http", URL: item.URL, Revision: credentialDigest(item.URL), BearerToken: item.Token, Sensitive: []string{item.Token}, CredentialRevision: credentialDigest(item.Token), IncludeTools: item.IncludeTools, DisabledTools: disabled}, nil
			}
		}
		return Admission{}, domainError("此来源未授权或凭据已撤销")
	}
	prefix, tail, ok := strings.Cut(source, "/")
	if !ok || !strings.HasPrefix(prefix, "plugin:") || tail == "" {
		return Admission{}, domainError("请使用清单里的插件来源 ID")
	}
	plugin := strings.TrimPrefix(prefix, "plugin:")
	enabled := false
	for _, name := range selected {
		if name == plugin {
			enabled = true
			break
		}
	}
	// Account connector login precedes chat activation. Its lifecycle may run
	// in an owned browser session without a chat selection; pluginSources still
	// resolves the package from this user's catalog and validates the runtime.
	// Standard MCP App archive/callback uses dedicated AppResourcePurpose /
	// AppWebPurpose so exact-source connected connectors work without opening
	// generic ResourcePurpose/WebPurpose/file-opener endpoints.
	automaticConnector := IsLocalConnector(plugin) && (purpose == AgentPurpose || purpose == CatalogPurpose)
	automaticAppConnector := !enabled && IsLocalConnector(plugin) && (purpose == AppResourcePurpose || purpose == AppWebPurpose)
	if !enabled && !automaticConnector && !automaticAppConnector && !(purpose == ConnectionPurpose && IsLocalConnector(plugin)) {
		return Admission{}, domainError("此插件尚未启用")
	}
	guideAvailable := true
	if automaticConnector && purpose == CatalogPurpose {
		err := s.connectedCatalog(ctx, id, plugin, org)
		guideAvailable = err == nil
		if err != nil && id.SessionID != "user:"+id.UserID {
			return Admission{}, err
		}
	}

	sources, err := s.pluginSources(ctx, id, plugin, org, purpose)
	if err != nil {
		return Admission{}, err
	}
	for _, item := range sources {
		if item.ID == source {
			if automaticAppConnector && (item.Connector == nil || item.Status != "可用") {
				return Admission{}, domainError("请先连接并验证账号")
			}
			if !guideAvailable {
				item.Guide = nil
			}
			if purpose == ConnectionPurpose {
				if item.Connector == nil {
					return Admission{}, domainError("此插件没有连接器认证声明")
				}
				item.IncludeTools = item.Connector.tools(item.Server, purpose)
				return item, nil
			}
			if item.Transport == "hosted" && item.Status != "可用" && item.Status != "未登录" && item.Status != "已过期" {
				return Admission{}, domainError("插件" + item.Status + "，请稍后重试")
			}
			if item.Status == "暂时不可用" {
				return Admission{}, domainError("插件暂时不可用")
			}
			if purpose != CatalogPurpose && (item.Status == "未登录" || item.Status == "已过期") {
				return Admission{}, domainError("请先填写或更新插件登录信息")
			}
			return item, nil
		}
	}
	return Admission{}, domainError("此插件来源暂时不可用")
}

// Resolve old App aliases against current packages, never archived permissions.
// Agent and public tool requests continue to accept canonical source IDs only.
func (s *Store) ResolveAppSource(ctx context.Context, id Identity, source string) (string, error) {
	if !strings.HasPrefix(source, "mcp-") {
		return source, nil
	}
	org, selected, err := s.owner(ctx, id)
	if err != nil {
		return "", err
	}
	for _, plugin := range selected {
		sources, err := s.pluginSources(ctx, id, plugin, org, AgentPurpose)
		if err != nil {
			continue
		}
		for _, admitted := range sources {
			if oldAppAlias(id.SessionID, plugin, admitted.Server) == source {
				return admitted.ID, nil
			}
		}
	}
	return "", domainError("此卡片的插件来源已不可用")
}

func oldAppAlias(session, plugin, server string) string {
	var encoded bytes.Buffer
	encoder := json.NewEncoder(&encoded)
	encoder.SetEscapeHTML(false)
	parts := make([]string, 0, 3)
	for _, value := range []string{session, plugin, server} {
		encoded.Reset()
		_ = encoder.Encode(value)
		parts = append(parts, strings.TrimSuffix(encoded.String(), "\n"))
	}
	digest := sha256.Sum256([]byte("[" + strings.Join(parts, ", ") + "]"))
	return "mcp-" + hex.EncodeToString(digest[:])[:24]
}

func (s *Store) pluginSources(ctx context.Context, id Identity, plugin, org string, purpose Purpose) ([]Admission, error) {
	if builtin, ok := s.BuiltinPackages[plugin]; plugin == "knowledge-library" && ok {
		pkg, err := s.loadPackage(builtin.Root, builtin.Digest, plugin)
		if err != nil {
			return nil, err
		}
		return []Admission{{ID: "plugin:knowledge-library/library", Plugin: plugin, Server: "library",
			Description: pkg.Description, DisplayName: pkg.DisplayName, Status: "可用",
			Digest: builtin.Digest, Revision: builtin.Digest,
			Transport: "builtin", PackageRoot: builtin.Root,
			Mentions: pkg.Mentions, Context: pkg.Context, Evidence: pkg.Evidence}}, nil
	}

	root, digest, pkg, err := s.PackageFor(ctx, id.UserID, org, plugin)
	if err != nil {
		return nil, domainError("插件包暂时不可用")
	}
	return s.pluginSourcesFromPackage(ctx, id, plugin, org, purpose, root, digest, pkg)
}

// Catalog scans reuse an already verified snapshot and their shared IO budget.
func (s *Store) pluginSourcesFromPackage(ctx context.Context, id Identity, plugin, org string, purpose Purpose, root, digest string, pkg *Package) ([]Admission, error) {
	if spec, ok := LookupBuiltinConnector(plugin); ok {
		if !s.ConnectorAvailable(ctx, plugin) {
			return nil, domainError(spec.UnavailableMessage)
		}
		connection, e := s.Connections.ReadConnection(ctx, pluginconfig.Identity{OrgID: org, UserID: id.UserID}, plugin)
		if e != nil {
			return nil, e
		}
		status := "未登录"
		if connection.Status == "connected" && s.Local.ConnectionMatches(id.UserID, plugin, connection.Digest, pkg) {
			status = "可用"
		}
		a := Admission{ID: "plugin:" + plugin + "/" + spec.Server, Plugin: plugin, Server: spec.Server, Transport: "builtin", CredentialRevision: "0", Status: status, Digest: digest, PackageRoot: root, Description: pkg.Description, DisplayName: pkg.DisplayName, Connector: pkg.Connector, Guide: pkg.Guide, IncludeTools: pkg.Connector.tools(spec.Server, purpose), ConnectionDigest: connection.Digest, ConnectionRevision: connection.Revision}
		if e := s.applyConnectorRules(ctx, id, org, &a, pkg, purpose); e != nil {
			return nil, e
		}
		return []Admission{a}, nil
	}
	var err error
	catalog := purpose == CatalogPurpose
	if s.Config == nil && !catalog {
		return nil, domainError("插件配置服务暂时不可用")
	}
	config := Configuration{Status: "ready"}
	if s.Config != nil && !catalog {
		config, err = s.Config.Load(ctx, org, id.UserID, plugin, root)
		if err != nil {
			return nil, domainError("请先填写插件配置")
		}
	}
	status := "可用"
	switch config.Status {
	case "required":
		status = "未登录"
	case "expired":
		status = "已过期"
	}
	var connection *pluginconfig.Connection
	if pkg.Connector != nil && !catalog {
		if s.Connections == nil {
			return nil, domainError("连接器服务暂时不可用")
		}
		connection, err = s.Connections.ReadConnection(ctx, pluginconfig.Identity{OrgID: org, UserID: id.UserID}, plugin)
		if err != nil {
			return nil, domainError("连接器状态暂时不可用")
		}
		if connection.Status != "connected" || !s.Local.ConnectionMatches(id.UserID, plugin, connection.Digest, pkg) || connection.ConfigRevision != config.PersonalRevision {
			status = "未登录"
			connection.State = map[string]any{}
		}
	}

	var networkPolicy map[string]any
	if pkg.RemoteEndpoint != "" {
		allowed, err := allowedAddresses(pkg.RemoteEndpoint)
		if err != nil {
			return nil, domainError("远程 MCP 网络策略暂时不可用")
		}
		addresses := make([]string, 0, len(allowed))
		for ip := range allowed {
			addresses = append(addresses, ip.String())
		}
		sort.Strings(addresses)
		networkPolicy = map[string]any{"url": pkg.RemoteEndpoint, "allowed_addresses": addresses}
	}
	sources := make([]Admission, 0, len(pkg.Servers))
	for server, definition := range pkg.Servers {
		transport := definition.Type
		if definition.Hosted != nil {
			transport = "hosted"
		}
		sensitive := append([]string(nil), config.Sensitive...)
		for header, value := range definition.Headers {
			if strings.EqualFold(header, "Authorization") {
				sensitive = append(sensitive, value, strings.TrimPrefix(value, "Bearer "))
			}
		}
		sourceStatus := status
		if transport == "hosted" {
			sourceStatus = "暂时不可用"
		}
		admitted := Admission{ID: "plugin:" + plugin + "/" + server, Plugin: plugin, Server: server, Description: redactText(pkg.Description, config.Sensitive), Status: sourceStatus, Digest: digest, Revision: strconv.FormatInt(config.GlobalRevision, 10), CredentialRevision: strconv.FormatInt(config.PersonalRevision, 10), Transport: transport, URL: definition.URL, Headers: definition.Headers, Credentials: config.Credentials, Environment: config.Env, Definition: &definition, PackageRoot: root, Sensitive: sensitive, Mentions: pkg.Mentions, Context: pkg.Context, Evidence: pkg.Evidence, DisplayName: pkg.DisplayName, Icon: pkg.Icon}
		admitted.RemoteNetworkPolicy = networkPolicy
		if pkg.Connector != nil {
			admitted.Connector = pkg.Connector
			if server == pkg.Connector.Lifecycle.Connect.Server {
				admitted.Guide = pkg.Guide
			}
			admitted.IncludeTools = pkg.Connector.tools(server, AgentPurpose)
		}
		if connection != nil {
			admitted.ConnectionDigest = connection.Digest
			admitted.ConnectionRevision = connection.Revision
			if _, managed := s.managedConnector(admitted); !managed {
				admitted.ConnectionState = connection.State
				admitted.Sensitive = append(admitted.Sensitive, connectionSecrets(connection.State)...)
			}
		}
		if catalog {
			admitted.Revision = "catalog:" + digest
		}
		if transport == "hosted" && s.Hosted != nil {
			admitted = s.Hosted(ctx, org, admitted)
			if status != "可用" {
				admitted.Status = status
			}
		}
		if managed, ok := s.managedConnector(admitted); ok && managed.Admission != nil {
			admitted, err = managed.Admission(ctx, pluginconfig.Identity{OrgID: org, UserID: id.UserID}, admitted, purpose)
			if err != nil {
				return nil, err
			}
		}
		if err := s.applyConnectorRules(ctx, id, org, &admitted, pkg, purpose); err != nil {
			return nil, err
		}
		sources = append(sources, admitted)
	}
	for server, reason := range pkg.Errors {
		sources = append(sources, Admission{ID: "plugin:" + plugin + "/" + server, Plugin: plugin, Server: server, Description: reason, Status: "暂时不可用"})
	}
	return sources, nil
}

// PackageFor keeps sandbox/builtin connectors independent of Hub installation
// snapshots while ordinary plugins retain their existing acquisition rules.
func (s *Store) PackageFor(ctx context.Context, user, org, name string) (string, string, *Package, error) {
	if builtin, ok := s.BuiltinPackages[name]; ok {
		pkg, err := s.loadPackage(builtin.Root, builtin.Digest, name)
		return builtin.Root, builtin.Digest, pkg, err
	}

	if IsLocalConnector(name) {
		if s.Local == nil {
			return "", "", nil, domainError("连接器目录暂时不可用")
		}
		key := connectorResolutionID{User: user, Name: name}
		memo, _ := ctx.Value(connectorResolutionKey{}).(map[connectorResolutionID]LocalConnector)
		if item, ok := memo[key]; ok {
			return item.Root, item.Digest, item.Package, nil
		}
		item, err := s.Local.Resolve(ctx, user, name)
		if err == nil && memo != nil {
			memo[key] = item
		}
		return item.Root, item.Digest, item.Package, err
	}
	var digest string
	var root sql.NullString
	err := s.DB.QueryRowContext(ctx, `SELECT digest,package_root FROM plugin_installation WHERE org_id=`+s.bind(1)+` AND owner_id=`+s.bind(2)+` AND plugin_id=`+s.bind(3), org, user, name).Scan(&digest, &root)
	if err != nil || !root.Valid {
		return "", "", nil, domainError("插件尚未安装或准备完成")
	}
	pkg, err := s.loadPackage(root.String, digest, name)
	return root.String, digest, pkg, err
}
func (s *Store) Expire(ctx context.Context, id Identity, admitted Admission) error {
	if admitted.Plugin == "" || s.Config == nil {
		return nil
	}
	org, _, err := s.owner(ctx, id)
	if err != nil {
		return err
	}
	revision, err := strconv.ParseInt(admitted.CredentialRevision, 10, 64)
	if err != nil {
		return err
	}
	return s.Config.Expire(ctx, org, id.UserID, admitted.Plugin, revision)
}

type sessionSource struct {
	ID           string   `json:"id"`
	Exposure     string   `json:"exposure"`
	EagerTools   []string `json:"eager_tools"`
	URL          string   `json:"url"`
	Description  string   `json:"description"`
	IncludeTools []string `json:"include_tools"`
	Token        string   `json:"-"`
	Revoked      bool     `json:"-"`
}

func (s *Store) sessionSources(id Identity) ([]sessionSource, error) {
	if id.SessionID == "" || strings.ContainsAny(id.SessionID, "/\\") || id.SessionID == ".." {
		return nil, domainError("会话 ID 无效")
	}
	root, err := os.OpenRoot(filepath.Join(s.Workspace, ".resource-meta", id.SessionID))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer root.Close()
	var sources []sessionSource
	if err := readPackageJSON(root, "mcp-sources.json", &sources); errors.Is(err, os.ErrNotExist) {
		return nil, nil
	} else if err != nil {
		return nil, err
	}
	var secrets map[string]*string
	if err := readPackageJSON(root, "mcp-credentials.json", &secrets); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	for i := range sources {
		if token, found := secrets[sources[i].ID]; found {
			if token == nil {
				sources[i].Revoked = true
			} else {
				sources[i].Token = *token
			}
		}
	}
	return sources, nil
}

type InstalledPackage struct {
	Name   string `json:"name"`
	Digest string `json:"digest"`
}

// PublishInstalled mirrors a successful Hub response. A network failure never
// turns an offline installation into a deletion; actual uninstall does.
// SyncOrganization keeps the user's installation mirror with its verified identity.
// Config and Host admission then share the same organization, including first login.
func (s *Store) SyncOrganization(ctx context.Context, user, org string) (bool, error) {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	changed := false
	for _, query := range []string{
		`UPDATE users SET org_id=$1 WHERE id=$2 AND COALESCE(org_id,'')<>$1`,
		`INSERT INTO plugin_installation(org_id,owner_id,plugin_id,digest,package_root) SELECT $1,owner_id,plugin_id,digest,package_root FROM plugin_installation WHERE owner_id=$2 AND org_id<>$1 ON CONFLICT(org_id,owner_id,plugin_id) DO NOTHING`,
		`DELETE FROM plugin_installation WHERE owner_id=$2 AND org_id<>$1`,
	} {
		result, err := tx.ExecContext(ctx, query, org, user)
		if err != nil {
			return false, err
		}
		count, err := result.RowsAffected()
		if err != nil {
			return false, err
		}
		changed = changed || count > 0
	}
	return changed, tx.Commit()
}

func (s *Store) PublishInstalled(ctx context.Context, session string, items []InstalledPackage) error {
	var user string
	var organization sql.NullString
	var err error
	if strings.HasPrefix(session, "user:") {
		user = strings.TrimPrefix(session, "user:")
		err = s.DB.QueryRowContext(ctx, `SELECT org_id FROM users WHERE id=`+s.bind(1), user).Scan(&organization)
	} else {
		err = s.DB.QueryRowContext(ctx, `SELECT s.user_id,u.org_id FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.id=`+s.bind(1), session).Scan(&user, &organization)
	}
	if err != nil || user == "" {
		return domainError("插件安装身份不可用")
	}
	org := organization.String
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	items = append([]InstalledPackage(nil), items...)
	sort.Slice(items, func(i, j int) bool { return items[i].Name < items[j].Name })
	current := map[string]bool{}
	for _, item := range items {
		if !validPackageName(item.Name) || item.Digest == "" || len(item.Digest) > 256 {
			return domainError("插件安装记录无效")
		}
		current[item.Name] = true
		_, err = tx.ExecContext(ctx, `INSERT INTO plugin_installation(org_id,owner_id,plugin_id,digest) VALUES (`+s.bind(1)+`,`+s.bind(2)+`,`+s.bind(3)+`,`+s.bind(4)+`) ON CONFLICT(org_id,owner_id,plugin_id) DO UPDATE SET package_root=CASE WHEN plugin_installation.digest=excluded.digest THEN plugin_installation.package_root ELSE NULL END,digest=excluded.digest WHERE plugin_installation.digest<>excluded.digest`, org, user, item.Name, item.Digest)
		if err != nil {
			return err
		}
	}
	rows, err := tx.QueryContext(ctx, `SELECT plugin_id FROM plugin_installation WHERE org_id=`+s.bind(1)+` AND owner_id=`+s.bind(2), org, user)
	if err != nil {
		return err
	}
	var removed []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			rows.Close()
			return err
		}
		if !current[name] {
			removed = append(removed, name)
		}
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	for _, name := range removed {
		if _, err := tx.ExecContext(ctx, `DELETE FROM plugin_installation WHERE org_id=`+s.bind(1)+` AND owner_id=`+s.bind(2)+` AND plugin_id=`+s.bind(3), org, user, name); err != nil {
			return err
		}
	}
	return tx.Commit()
}
func (s *Store) PublishPackage(ctx context.Context, session, plugin, digest, path string) error {
	if !validPackageName(plugin) || session == "" || strings.ContainsAny(session, "/\\") {
		return domainError("插件身份无效")
	}
	expected := filepath.Join(s.Workspace, ".resource-meta", session, "registry-cache", "plugins", plugin)
	if strings.HasPrefix(session, "user:") {
		user := strings.TrimPrefix(session, "user:")
		if user == "" || strings.ContainsAny(user, "/\\") || user == "." || user == ".." {
			return domainError("插件身份无效")
		}
		home := strings.Trim(regexp.MustCompile(`[^A-Za-z0-9_.-]+`).ReplaceAllString(user, "-"), "/.")
		if home == "" {
			home = "anon"
		}
		expected = filepath.Join(s.Workspace, "users", home, ".blade", "plugin-cache", "plugins", plugin)
	}
	base, err := filepath.EvalSymlinks(expected)
	if err != nil {
		return err
	}
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		return err
	}
	relative, err := filepath.Rel(base, resolved)
	if err != nil || relative == "." || filepath.IsAbs(relative) || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		return domainError("插件包不属于当前会话的服务端缓存")
	}
	if _, err := LoadPackage(resolved, plugin); err != nil {
		return err
	}
	var result sql.Result
	if strings.HasPrefix(session, "user:") {
		result, err = s.DB.ExecContext(ctx, `UPDATE plugin_installation SET package_root=`+s.bind(1)+` WHERE owner_id=`+s.bind(2)+` AND org_id=COALESCE((SELECT org_id FROM users WHERE id=`+s.bind(3)+`),'') AND plugin_id=`+s.bind(4)+` AND digest=`+s.bind(5), resolved, strings.TrimPrefix(session, "user:"), strings.TrimPrefix(session, "user:"), plugin, digest)
	} else {
		result, err = s.DB.ExecContext(ctx, `UPDATE plugin_installation SET package_root=`+s.bind(1)+` WHERE EXISTS(SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.id=`+s.bind(2)+` AND s.user_id=plugin_installation.owner_id AND COALESCE(u.org_id,'')=plugin_installation.org_id) AND plugin_id=`+s.bind(3)+` AND digest=`+s.bind(4), resolved, session, plugin, digest)
	}
	if err != nil {
		return err
	}
	changed, err := result.RowsAffected()
	if err != nil || changed != 1 {
		return domainError("插件安装版本已变化，请重新准备")
	}
	return nil
}

func credentialDigest(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

type AdmissionError string

func (e AdmissionError) Error() string { return string(e) }
func domainError(message string) error { return AdmissionError(message) }

func (s *Store) loadPackage(root, digest, plugin string) (*Package, error) {
	key := packageKey{root, digest, plugin}
	s.packageMu.Lock()
	cached := s.packages[key]
	s.packageMu.Unlock()
	if cached != nil {
		return cached, nil
	}
	pkg, err := LoadPackage(root, plugin)
	if err != nil {
		return nil, err
	}
	s.packageMu.Lock()
	defer s.packageMu.Unlock()
	if len(s.packages) >= 256 {
		s.packages = nil
	}
	if s.packages == nil {
		s.packages = map[packageKey]*Package{}
	}
	s.packages[key] = pkg
	return pkg, nil
}

func (s *Store) withBuiltinKnowledge(selected []string) []string {
	if s.BuiltinPackages["knowledge-library"].Root == "" {
		return selected
	}
	for _, name := range selected {
		if name == "knowledge-library" {
			return selected
		}
	}
	return append(selected, "knowledge-library")
}

type connectorResolutionKey struct{}
type connectorResolutionID struct{ User, Name string }
