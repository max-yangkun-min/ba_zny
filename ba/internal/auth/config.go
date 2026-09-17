package auth

import (
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
	"gopkg.in/yaml.v3"
)

// LoadConfig uses the same deployment file discovery and effective defaults as
// Python AuthConfig 0.4.20. repoRoot is supplied by the existing BA bootstrap.
func LoadConfig(repoRoot string) (bladeauth.Config, error) {
	path := strings.TrimSpace(os.Getenv("OAUTH_CONFIG_YAML_PATH"))
	if path == "" {
		path = strings.TrimSpace(os.Getenv("OAUTH_CONFIG_YAML_DEFAULT_PATH"))
	}
	if path == "" {
		path = filepath.Join(repoRoot, "configs", "oauth_config.yaml")
	}
	path, err := expandHome(path)
	if err != nil {
		return bladeauth.Config{}, err
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return bladeauth.Config{}, fmt.Errorf("read OAuth configuration: %w", err)
	}
	var data map[string]any
	if err := yaml.Unmarshal(raw, &data); err != nil {
		return bladeauth.Config{}, fmt.Errorf("invalid OAuth YAML: %w", err)
	}
	if data == nil {
		data = map[string]any{}
	}
	if _, ok := data["oauth"]; !ok {
		if value, exists := data["casdoor"]; exists {
			data["oauth"] = value
		}
	}
	// Only the legacy flat environment settings supported by Python are filled;
	// explicit YAML leaves always win, including false and zero.
	envFields := map[string]string{
		"CASDOOR_CLIENT_ID": "oauth.client_id", "CASDOOR_CLIENT_SECRET": "oauth.client_secret",
		"BLADE_AGENT_LICENSE_SERVICE_TOKEN": "oauth.service_key",
		"INTERNAL_CASDOOR_ENDPOINT":         "oauth.internal_endpoint", "PUBLIC_CASDOOR_PORT": "oauth.public_port",
		"COOKIE_NAME": "cookie.name", "COOKIE_SECURE": "cookie.secure", "COOKIE_SAME_SITE": "cookie.same_site",
		"BLADE_PAT_SIGNING_SECRET": "pat.signing_secret", "JWKS_CACHE_TTL_SECONDS": "jwks_cache_ttl_seconds",
		"BLADE_AUTH_REVOCATION_CHECK": "verify.revocation_check", "BLADE_AUTH_REVOCATION_CACHE_TTL_SECONDS": "verify.revocation_cache_ttl_seconds",
	}
	for env, field := range envFields {
		value, present := os.LookupEnv(env)
		if !present {
			continue
		}
		parts := strings.Split(field, ".")
		target := data
		if len(parts) == 2 {
			existing, exists := data[parts[0]]
			if !exists || existing == nil {
				existing = map[string]any{}
				data[parts[0]] = existing
			}
			var ok bool
			target, ok = existing.(map[string]any)
			if !ok {
				continue
			}
		}
		leaf := parts[len(parts)-1]
		if _, exists := target[leaf]; exists {
			continue
		}
		var parsed any = value
		switch leaf {
		case "secure":
			b, e := pythonBool(value)
			if e != nil {
				return bladeauth.Config{}, fmt.Errorf("invalid %s", env)
			}
			parsed = b
		case "public_port", "jwks_cache_ttl_seconds":
			n, e := strconv.Atoi(value)
			if e != nil {
				return bladeauth.Config{}, fmt.Errorf("invalid %s", env)
			}
			parsed = n
		case "revocation_cache_ttl_seconds":
			n, e := strconv.ParseFloat(value, 64)
			if e != nil {
				return bladeauth.Config{}, fmt.Errorf("invalid %s", env)
			}
			parsed = n
		}
		target[leaf] = parsed
	}
	oauth, ok := data["oauth"].(map[string]any)
	if !ok {
		return bladeauth.Config{}, fmt.Errorf("oauth must be a mapping")
	}
	version := 2
	if _, single := oauth["mock_user"]; single {
		_, list := oauth["mock_users"]
		_, file := oauth["mock_users_file"]
		if !list && !file {
			version = 1
		}
	}
	explicitVersion := 0
	for _, key := range []string{"config_version", "manifest_version"} {
		if value := data[key]; value != nil {
			parsed, e := strconv.Atoi(fmt.Sprint(value))
			if e != nil || (parsed != 1 && parsed != 2) {
				return bladeauth.Config{}, fmt.Errorf("%s must be 1 or 2", key)
			}
			if explicitVersion != 0 && explicitVersion != parsed {
				return bladeauth.Config{}, fmt.Errorf("configuration versions must match")
			}
			explicitVersion, version = parsed, parsed
		}
	}
	if version == 1 {
		for _, key := range []string{"mock_users", "mock_users_file"} {
			if _, exists := oauth[key]; exists {
				return bladeauth.Config{}, fmt.Errorf("config_version=1 does not support oauth.%s", key)
			}
		}
	}
	if file, exists := oauth["mock_users_file"]; exists && file != nil {
		if _, exists := oauth["mock_users"]; exists {
			return bladeauth.Config{}, fmt.Errorf("mock_users and mock_users_file cannot be combined")
		}
		name, ok := file.(string)
		if !ok || strings.TrimSpace(name) == "" {
			return bladeauth.Config{}, fmt.Errorf("invalid mock_users_file")
		}
		name, err = expandHome(name)
		if err != nil {
			return bladeauth.Config{}, err
		}
		if !filepath.IsAbs(name) {
			name = filepath.Join(filepath.Dir(path), name)
		}
		usersRaw, e := os.ReadFile(name)
		if e != nil {
			return bladeauth.Config{}, fmt.Errorf("read mock users: %w", e)
		}
		var users any
		if e = yaml.Unmarshal(usersRaw, &users); e != nil {
			return bladeauth.Config{}, fmt.Errorf("invalid mock users YAML: %w", e)
		}
		if users == nil {
			users = []any{}
		}
		if mapping, ok := users.(map[string]any); ok {
			if len(mapping) == 0 {
				users = []any{}
			} else if value, exists := mapping["mock_users"]; exists {
				users = value
			} else if value, exists := mapping["users"]; exists {
				users = value
			} else {
				return bladeauth.Config{}, fmt.Errorf("mock users mapping requires mock_users or users")
			}
		}
		if _, ok := users.([]any); !ok {
			return bladeauth.Config{}, fmt.Errorf("mock users must be a list")
		}
		oauth["mock_users"] = users
	}
	if oauth["mock_user"] != nil {
		if _, exists := oauth["mock_users"]; exists {
			return bladeauth.Config{}, fmt.Errorf("mock_user and mock_users cannot be combined")
		}
	}
	for _, key := range []string{"client_id", "client_secret"} {
		if _, ok := oauth[key].(string); !ok {
			return bladeauth.Config{}, fmt.Errorf("oauth.%s is required", key)
		}
	}
	if verify, exists := data["verify"]; exists {
		mapping, ok := verify.(map[string]any)
		if !ok {
			return bladeauth.Config{}, fmt.Errorf("verify must be a mapping")
		}
		for key := range mapping {
			switch key {
			case "mode", "issuer", "audience", "allowed_clients", "revocation_check", "revocation_cache_ttl_seconds":
			default:
				return bladeauth.Config{}, fmt.Errorf("unknown verify field %s", key)
			}
		}
	}
	if cookie, exists := data["cookie"]; exists {
		if _, ok := cookie.(map[string]any); !ok {
			return bladeauth.Config{}, fmt.Errorf("cookie must be a mapping")
		}
	}
	for section, fields := range map[string][]string{
		"":       {"jwks_cache_ttl_seconds"},
		"oauth":  {"provider", "mock", "mock_users", "deploy_mode", "public_port", "internal_endpoint", "service_key"},
		"cookie": {"name", "refresh_name", "secure", "same_site", "refresh_max_age_seconds"},
		"verify": {"mode", "revocation_check", "revocation_cache_ttl_seconds", "allowed_clients"},
	} {
		mapping := data
		if section != "" {
			mapping, _ = data[section].(map[string]any)
		}
		for _, field := range fields {
			if value, exists := mapping[field]; exists && value == nil {
				return bladeauth.Config{}, fmt.Errorf("%s cannot be null", strings.TrimPrefix(section+"."+field, "."))
			}
		}
	}
	if err := normalizeConfigBooleans(data); err != nil {
		return bladeauth.Config{}, err
	}
	// JSON decoding retains exact string identity types; YAML decoding directly
	// into SDK Claims would silently coerce numeric sub values to strings.
	encoded, err := json.Marshal(data)
	if err != nil {
		return bladeauth.Config{}, fmt.Errorf("invalid OAuth configuration")
	}
	cfg := bladeauth.DefaultConfig()
	cfg.OAuth.Provider = "casdoor"
	cfg.OAuth.DeployMode = "box"
	cfg.Verify.Mode = "off"
	cfg.Verify.RevocationCheck = "online"
	cfg.Verify.RevocationCacheTTLSeconds = 5
	if err = json.Unmarshal(encoded, &cfg); err != nil {
		return bladeauth.Config{}, fmt.Errorf("invalid OAuth configuration types: %w", err)
	}
	if err = validateMockLogin(oauth, cfg.OAuth.Mock); err != nil {
		return bladeauth.Config{}, err
	}
	if err = validateConfig(cfg); err != nil {
		return bladeauth.Config{}, err
	}
	if !cfg.OAuth.Mock {
		endpoint := strings.TrimRight(strings.TrimSpace(os.Getenv("BLADE_SERVICE_OAUTH_URL")), "/")
		if endpoint == "" {
			return bladeauth.Config{}, fmt.Errorf("non-mock authentication requires BLADE_SERVICE_OAUTH_URL")
		}
		if err := validateOAuthEndpoint(endpoint); err != nil {
			return bladeauth.Config{}, err
		}
		cfg.OAuth.InternalEndpoint = endpoint
	}
	// SDK zero means default, while Python explicit zero means no revocation
	// cache. A negative TTL disables cache reuse without changing online checks.
	if cfg.Verify.RevocationCacheTTLSeconds == 0 {
		cfg.Verify.RevocationCacheTTLSeconds = -1
	}
	if cfg.JWKSCacheTTL == 0 {
		cfg.JWKSCacheTTL = -1
	}
	return cfg, nil
}

func validateConfig(cfg bladeauth.Config) error {
	switch cfg.Verify.Mode {
	case "off", "warn", "enforce":
	default:
		return fmt.Errorf("invalid verify.mode")
	}
	switch cfg.Verify.RevocationCheck {
	case "online", "off":
	default:
		return fmt.Errorf("invalid verify.revocation_check")
	}
	switch cfg.OAuth.Provider {
	case "casdoor", "blade-oauth":
	default:
		return fmt.Errorf("invalid oauth.provider")
	}
	switch cfg.OAuth.DeployMode {
	case "box":
	case "server":
		if cfg.OAuth.PublicEndpoint == "" {
			return fmt.Errorf("server deployment requires public_endpoint")
		}
	default:
		return fmt.Errorf("invalid oauth.deploy_mode")
	}
	switch cfg.Cookie.SameSite {
	case "lax", "strict", "none":
	default:
		return fmt.Errorf("invalid cookie.same_site")
	}
	if strings.EqualFold(strings.TrimSpace(os.Getenv("BLADE_ENV")), "production") {
		if cfg.OAuth.Mock {
			return fmt.Errorf("production forbids mock authentication")
		}
		if strings.TrimSpace(os.Getenv("BLADE_SERVICE_OAUTH_URL")) == "" {
			return fmt.Errorf("production requires BLADE_SERVICE_OAUTH_URL")
		}
		if strings.TrimSpace(os.Getenv("BLADE_AGENT_LICENSE_SERVICE_TOKEN")) == "" {
			return fmt.Errorf("production requires BLADE_AGENT_LICENSE_SERVICE_TOKEN")
		}
	}
	users := cfg.OAuth.MockUsers
	if cfg.OAuth.MockUsers != nil && cfg.OAuth.MockUser != nil {
		return fmt.Errorf("mock_user and mock_users cannot be combined")
	}
	if cfg.OAuth.MockUser != nil {
		users = []bladeauth.Claims{*cfg.OAuth.MockUser}
	}
	if cfg.OAuth.Mock && len(users) == 0 {
		return fmt.Errorf("mock authentication requires configured users")
	}
	seen := map[string]bool{}
	for _, user := range users {
		if strings.TrimSpace(user.Sub) == "" || seen[user.Sub] {
			return fmt.Errorf("mock users require distinct nonempty sub values")
		}
		seen[user.Sub] = true
	}
	return nil
}

func normalizeConfigBooleans(data map[string]any) error {
	fields := map[string][]string{"oauth": {"mock", "mock_login_page"}, "cookie": {"secure"}}
	for section, names := range fields {
		mapping, _ := data[section].(map[string]any)
		for _, name := range names {
			if value, exists := mapping[name]; exists {
				normalized, err := configBool(value)
				if err != nil {
					return fmt.Errorf("invalid %s.%s", section, name)
				}
				mapping[name] = normalized
			}
		}
	}
	oauth, _ := data["oauth"].(map[string]any)
	users, _ := oauth["mock_users"].([]any)
	if single := oauth["mock_user"]; single != nil {
		users = []any{single}
	}
	for _, raw := range users {
		if user, ok := raw.(map[string]any); ok {
			if value, exists := user["is_admin"]; exists {
				normalized, err := configBool(value)
				if err != nil {
					return fmt.Errorf("invalid mock user is_admin")
				}
				user["is_admin"] = normalized
			}
		}
	}
	return nil
}

func configBool(value any) (bool, error) {
	switch v := value.(type) {
	case bool:
		return v, nil
	case string:
		return pythonBool(v)
	case int:
		if v == 0 || v == 1 {
			return v == 1, nil
		}
	case float64:
		if v == 0 || v == 1 {
			return v == 1, nil
		}
	}
	return false, fmt.Errorf("invalid boolean")
}

// Python's existing settings parser accepts these common environment booleans.
func pythonBool(value string) (bool, error) {
	switch strings.ToLower(value) {
	case "1", "true", "t", "yes", "y", "on":
		return true, nil
	case "0", "false", "f", "no", "n", "off":
		return false, nil
	default:
		return false, fmt.Errorf("invalid boolean")
	}
}

func validateMockLogin(oauth map[string]any, mock bool) error {
	value, exists := oauth["mock_login_page"]
	if !exists {
		return nil
	}
	enabled, ok := value.(bool)
	if !ok {
		return fmt.Errorf("invalid oauth.mock_login_page")
	}
	if !enabled {
		return nil
	}
	if !mock {
		return fmt.Errorf("mock_login_page requires mock authentication")
	}
	users, _ := oauth["mock_users"].([]any)
	if single := oauth["mock_user"]; single != nil {
		users = []any{single}
	}
	identifiers := map[string]bool{}
	for _, raw := range users {
		user, ok := raw.(map[string]any)
		if !ok {
			return fmt.Errorf("invalid mock login user")
		}
		password, _ := user["password"].(string)
		if password == "" {
			return fmt.Errorf("mock login users require passwords")
		}
		found := false
		for _, field := range []string{"preferred_username", "email"} {
			identifier, _ := user[field].(string)
			if identifier == "" {
				continue
			}
			if identifiers[identifier] {
				return fmt.Errorf("mock login identifiers must be unique")
			}
			identifiers[identifier], found = true, true
		}
		if !found {
			return fmt.Errorf("mock login users require a username or email")
		}
	}
	return nil
}

func validateOAuthEndpoint(endpoint string) error {
	u, err := url.Parse(endpoint)
	if err != nil || u.Hostname() == "" || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || strings.ContainsAny(endpoint, "\\?#") {
		return fmt.Errorf("invalid BLADE_SERVICE_OAUTH_URL")
	}
	if port := u.Port(); port != "" {
		n, e := strconv.Atoi(port)
		if e != nil || n < 0 || n > 65535 {
			return fmt.Errorf("invalid BLADE_SERVICE_OAUTH_URL port")
		}
	}
	return nil
}

func expandHome(path string) (string, error) {
	if path == "~" || strings.HasPrefix(path, "~/") {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		if path == "~" {
			return home, nil
		}
		return filepath.Join(home, strings.TrimPrefix(path, "~/")), nil
	}
	return path, nil
}
