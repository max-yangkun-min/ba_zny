package auth

import (
	"context"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeConfig(t *testing.T, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "auth.yaml")
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("OAUTH_CONFIG_YAML_PATH", path)
	return path
}

// Config is a security boundary: preserve YAML precedence, provider defaults,
// explicit disabled caches and relative user sources across both languages.
func TestLoadConfigPrecedenceAndMockUsers(t *testing.T) {
	path := writeConfig(t, `config_version: 2
oauth:
  client_id: yaml-client
  client_secret: test
  mock: true
  mock_users_file: users.yaml
cookie:
  secure: false
verify:
  revocation_cache_ttl_seconds: 0
jwks_cache_ttl_seconds: 0
`)
	if err := os.WriteFile(filepath.Join(filepath.Dir(path), "users.yaml"), []byte("users:\n  - sub: '-1'\n    name: First\n  - sub: '-2'\n    name: 第二用户\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CASDOOR_CLIENT_ID", "env-client")
	t.Setenv("COOKIE_SECURE", "yes")
	t.Setenv("COOKIE_NAME", "from-env")
	t.Setenv("BLADE_AUTH_REVOCATION_CACHE_TTL_SECONDS", "99")
	cfg, err := LoadConfig("unused")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.OAuth.ClientID != "yaml-client" || cfg.OAuth.Provider != "casdoor" || cfg.Cookie.Secure || cfg.Cookie.Name != "from-env" || cfg.Verify.RevocationCacheTTLSeconds >= 0 || cfg.JWKSCacheTTL >= 0 {
		t.Fatal("configuration precedence/defaults differ from Python")
	}
	v := newTestVerifier(t, cfg)
	for _, sub := range []string{"-1", "-2"} {
		got, err := v.Verify(context.Background(), Credential{Token: "sk-blade-v3-" + sub, Source: BearerSource})
		if err != nil || got.Claims.Sub != sub {
			t.Fatalf("configured mock identity unavailable: %v", err)
		}
	}
	if _, err := v.Verify(context.Background(), Credential{Token: "sk-blade-v3-unknown", Source: BearerSource}); err == nil {
		t.Fatal("unconfigured mock identity accepted")
	}
}

func TestLoadConfigDiscoveryAndServiceOverride(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "configs"), 0700); err != nil {
		t.Fatal(err)
	}
	raw := []byte("oauth:\n  client_id: ba\n  client_secret: test\n  internal_endpoint: http://ignored\n")
	repoPath := filepath.Join(root, "configs", "oauth_config.yaml")
	if err := os.WriteFile(repoPath, raw, 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("OAUTH_CONFIG_YAML_PATH", "")
	t.Setenv("OAUTH_CONFIG_YAML_DEFAULT_PATH", "")
	t.Setenv("BLADE_SERVICE_OAUTH_URL", " http://oauth.local:19000/ ")
	t.Setenv("BLADE_AGENT_LICENSE_SERVICE_TOKEN", "bk-branding")
	cfg, err := LoadConfig(root)
	if err != nil || cfg.OAuth.InternalEndpoint != "http://oauth.local:19000" || cfg.OAuth.ServiceKey != "bk-branding" {
		t.Fatalf("service override missing: %v", err)
	}
	t.Setenv("OAUTH_CONFIG_YAML_DEFAULT_PATH", repoPath)
	if _, err := LoadConfig("missing-root"); err != nil {
		t.Fatal("image default discovery failed", err)
	}
	t.Setenv("BLADE_SERVICE_OAUTH_URL", "")
	if _, err := LoadConfig(root); err == nil {
		t.Fatal("nonmock used default upstream without service config")
	}
	t.Setenv("BLADE_SERVICE_OAUTH_URL", "http://user:password@oauth")
	if _, err := LoadConfig(root); err == nil {
		t.Fatal("credential-bearing upstream URL accepted")
	}
}

func TestLoadConfigRejectsPolicyAndIdentityMistakes(t *testing.T) {
	base := "oauth:\n  client_id: ba\n  client_secret: test\n  mock: true\n  mock_user: {sub: '-1'}\n"
	for _, tc := range []struct{ name, raw string }{
		{"mock_login_password", strings.Replace(base, "mock: true", "mock: true\n  mock_login_page: true", 1)},
		{"jwks_null", base + "jwks_cache_ttl_seconds: null\n"},
		{"cookie_null", base + "cookie: null\n"},
		{"service_key_null", strings.Replace(base, "client_secret: test", "client_secret: test\n  service_key: null", 1)},
		{"mode", base + "verify: {mode: enforce-typo}\n"},
		{"revocation", base + "verify: {revocation_check: offline-typo}\n"},
		{"unknown_verify", base + "verify: {revocation_checks: off}\n"},
		{"version", base + "config_version: 3\n"},
		{"version_mismatch", base + "config_version: 1\nmanifest_version: 2\n"},
		{"v1_list", strings.Replace(base, "mock_user: {sub: '-1'}", "mock_users: [{sub: '-1'}]", 1) + "config_version: 1\n"},
		{"numeric_subject", strings.Replace(base, "sub: '-1'", "sub: 12", 1)},
		{"duplicate_subject", strings.Replace(base, "mock_user: {sub: '-1'}", "mock_users: [{sub: '-1'}, {sub: '-1'}]", 1)},
		{"ambiguous_users", strings.Replace(base, "mock_user: {sub: '-1'}", "mock_user: {sub: '-1'}\n  mock_users: [{sub: '-2'}]", 1)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			writeConfig(t, tc.raw)
			if _, err := LoadConfig("unused"); err == nil {
				t.Fatal("invalid configuration accepted")
			}
		})
	}
	t.Run("production", func(t *testing.T) {
		writeConfig(t, base)
		t.Setenv("BLADE_ENV", "production")
		if _, err := LoadConfig("unused"); err == nil {
			t.Fatal("production accepted mock")
		}
	})
}

func TestProductionRequiresLicenseConfigurationAtStartup(t *testing.T) {
	writeConfig(t, "oauth:\n  client_id: ba\n  client_secret: test\n")
	t.Setenv("BLADE_ENV", "production")
	t.Setenv("BLADE_SERVICE_OAUTH_URL", "http://oauth.local")
	t.Setenv("BLADE_AGENT_LICENSE_SERVICE_TOKEN", "")
	if _, err := LoadConfig("unused"); err == nil {
		t.Fatal("production started without license credential")
	}
	t.Setenv("BLADE_AGENT_LICENSE_SERVICE_TOKEN", "test-service-credential")
	if _, err := LoadConfig("unused"); err != nil {
		t.Fatal(err)
	}
}

func TestMockConstructorRejectsAmbiguousUsers(t *testing.T) {
	cfg := verifierConfig()
	cfg.OAuth.Mock = true
	cfg.OAuth.MockUser = &bladeauth.Claims{Sub: "-1"}
	for _, users := range [][]bladeauth.Claims{{{Sub: "-2"}}, {}} {
		cfg.OAuth.MockUsers = users
		if _, err := NewCredentialVerifier(cfg); err == nil {
			t.Fatal("ambiguous constructor users accepted")
		}
	}
}

func TestLegacyBooleanAndMockLoginValidation(t *testing.T) {
	writeConfig(t, "oauth:\n  client_id: ba\n  client_secret: test\n  mock: true\n  mock_user: {sub: '-1'}\n")
	for _, value := range []string{"yes", "on", "y"} {
		t.Setenv("COOKIE_SECURE", value)
		cfg, err := LoadConfig("unused")
		if err != nil || !cfg.Cookie.Secure {
			t.Fatalf("Python boolean %q rejected: %v", value, err)
		}
	}
	base := "oauth:\n  client_id: ba\n  client_secret: test\n  mock: true\n  mock_login_page: true\n  mock_users:\n"
	for _, tc := range []struct {
		name, users string
		valid       bool
	}{
		{"valid", "    - {sub: '-1', password: dev, preferred_username: first}\n    - {sub: '-2', password: dev, email: second@local}\n", true},
		{"missing_password", "    - {sub: '-1', preferred_username: first}\n", false},
		{"missing_identifier", "    - {sub: '-1', password: dev}\n", false},
		{"duplicate_identifier", "    - {sub: '-1', password: dev, preferred_username: same}\n    - {sub: '-2', password: dev, email: same}\n", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			writeConfig(t, base+tc.users)
			_, err := LoadConfig("unused")
			if (err == nil) != tc.valid {
				t.Fatalf("valid=%v err=%v", tc.valid, err)
			}
		})
	}
}

func TestMockUsersFileRejectsMalformedMappingsInRealMode(t *testing.T) {
	for _, contents := range []string{"typo: []\n", "users: null\n"} {
		path := writeConfig(t, "oauth:\n  client_id: ba\n  client_secret: test\n  mock: false\n  mock_users_file: users.yaml\n")
		t.Setenv("BLADE_SERVICE_OAUTH_URL", "http://oauth.local")
		if err := os.WriteFile(filepath.Join(filepath.Dir(path), "users.yaml"), []byte(contents), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := LoadConfig("unused"); err == nil {
			t.Fatal("malformed users file silently accepted in real mode")
		}
	}
}

func TestYAMLBooleanSpellingsFollowPython(t *testing.T) {
	writeConfig(t, `oauth:
  client_id: ba
  client_secret: test
  mock: on
  mock_login_page: yes
  mock_users:
    - sub: '-1'
      password: dev
      preferred_username: dev
      is_admin: 'yes'
cookie:
  secure: yes
`)
	cfg, err := LoadConfig("unused")
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.OAuth.Mock || !cfg.Cookie.Secure || cfg.OAuth.MockUsers[0].IsAdmin == nil || !*cfg.OAuth.MockUsers[0].IsAdmin {
		t.Fatal("Python boolean inputs changed meaning")
	}
}

// Keep real shipped YAML consumable by the same loader A5 will use. This catches
// schema/normalization drift between SDK releases, not individual flag values.
func TestShippedOAuthTemplatesLoad(t *testing.T) {
	for _, name := range []string{"server", "box", "example", "mock"} {
		t.Run(name, func(t *testing.T) {
			root := filepath.Join("..", "..", "..")
			t.Setenv("OAUTH_CONFIG_YAML_PATH", filepath.Join(root, "configs", "oauth_config."+name+".yaml"))
			t.Setenv("BLADE_SERVICE_OAUTH_URL", "http://oauth.test")
			cfg, err := LoadConfig(root)
			if err != nil {
				t.Fatal(err)
			}
			newTestVerifier(t, cfg)
		})
	}
}

// Python 0.4.18 fills missing leaves under a null parent, but never replaces
// an explicitly supplied leaf. Keep this normalization boundary across SDKs.
func TestLegacyEnvironmentNullBoundary(t *testing.T) {
	for _, field := range []struct{ section, leaf, env, value string }{
		{"oauth", "client_id", "CASDOOR_CLIENT_ID", "env-client"},
		{"cookie", "name", "COOKIE_NAME", "env-cookie"},
		{"verify", "revocation_check", "BLADE_AUTH_REVOCATION_CHECK", "online"},
	} {
		for _, parentNull := range []bool{true, false} {
			name := field.section + "_leaf"
			if parentNull {
				name = field.section + "_parent"
			}
			t.Run(name, func(t *testing.T) {
				raw := "oauth:\n  client_id: ba\n  client_secret: test\n"
				if field.section == "oauth" {
					raw = ""
				}
				if parentNull {
					raw += field.section + ": null\n"
				} else {
					raw += field.section + ":\n  " + field.leaf + ": null\n"
					if field.section == "oauth" {
						raw += "  client_secret: test\n"
					}
				}
				writeConfig(t, raw)
				t.Setenv(field.env, field.value)
				t.Setenv("CASDOOR_CLIENT_SECRET", "test")
				t.Setenv("BLADE_SERVICE_OAUTH_URL", "http://oauth.test")
				cfg, err := LoadConfig("unused")
				if (err == nil) != parentNull {
					t.Fatalf("parentNull=%v err=%v", parentNull, err)
				}
				if parentNull {
					got := map[string]string{"oauth": cfg.OAuth.ClientID, "cookie": cfg.Cookie.Name, "verify": cfg.Verify.RevocationCheck}[field.section]
					if got != field.value {
						t.Fatal("legacy environment did not fill missing leaf")
					}
				}
			})
		}
	}
}

func TestLoadConfigBrowserLogin(t *testing.T) {
	const base = "oauth:\n  client_id: ba\n  client_secret: test\n  mock: true\n"
	for _, tc := range []struct {
		name, version, fields, sub, password string
	}{
		{"v1", "1", "  mock_user: {sub: first, preferred_username: one, password: ' pass '}\n", "first", " pass "},
		{"v2", "2", "  mock_users: [{sub: first, email: one@example.test, password: pass}, {sub: second, preferred_username: two, password: other}]\n", "first", "pass"},
		{"file", "2", "  mock_users_file: users.yaml\n", "file-user", "file-pass"},
		{"missing password", "2", "  mock_users: [{sub: user, preferred_username: one}]\n", "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := writeConfig(t, "config_version: "+tc.version+"\ncallback_base_url: https://fallback.test/callback\n"+base+"  mock_login_page: yes\n"+tc.fields)
			if tc.name == "file" {
				if err := os.WriteFile(filepath.Join(filepath.Dir(path), "users.yaml"), []byte("users: [{sub: file-user, email: one@example.test, password: file-pass}]"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			cfg, err := LoadLoginConfig("unused")
			if tc.sub == "" {
				if err == nil || !strings.Contains(err.Error(), "password") {
					t.Fatalf("expected password validation, got %v", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if !cfg.MockLoginPage || cfg.MockUsers[0].Claims.Sub != tc.sub || cfg.MockUsers[0].Password != tc.password ||
				cfg.CallbackBaseURL != "https://fallback.test/callback" {
				t.Fatal("login metadata was lost")
			}
			if tc.name == "v2" && cfg.MockUsers[1].Claims.Sub != "second" {
				t.Fatal("mock user order changed")
			}
		})
	}
	t.Run("default", func(t *testing.T) {
		writeConfig(t, base)
		cfg, err := LoadLoginConfig("unused")
		if err != nil || len(cfg.MockUsers) != 1 || cfg.MockUsers[0].Claims.Sub != bladeauth.DefaultMockUser().Sub {
			t.Fatalf("default mock user unavailable: %v", err)
		}
		t.Setenv("BLADE_ENV", "production")
		if _, err := LoadLoginConfig("unused"); err == nil || !strings.Contains(err.Error(), "production forbids mock") {
			t.Fatalf("production mock was not rejected: %v", err)
		}
	})
}
