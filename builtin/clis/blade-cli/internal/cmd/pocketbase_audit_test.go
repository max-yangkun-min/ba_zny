package cmd

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/pbclient"
)

func rule(s string) pbclient.Rule { return &s }

// ownerScoped is a well-formed personal-data business collection (should be clean).
func ownerScoped(name string) pbclient.Collection {
	return pbclient.Collection{
		Name:       name,
		Type:       "base",
		ListRule:   rule(`@request.auth.id != "" && owner = @request.auth.id`),
		ViewRule:   rule(`@request.auth.id != "" && owner = @request.auth.id`),
		CreateRule: rule(`@request.auth.id != "" && @request.body.owner = @request.auth.id`),
		UpdateRule: rule(`owner = @request.auth.id && @request.body.owner = @request.auth.id`),
		DeleteRule: rule(`owner = @request.auth.id`),
	}
}

func countBlocks(r auditReport) int { return r.blockCount() }

func hasFinding(r auditReport, col, sev string) bool {
	for _, f := range r.Findings {
		if f.Collection == col && f.Severity == sev {
			return true
		}
	}
	return false
}

func TestAudit_OwnerScopedIsClean(t *testing.T) {
	r := auditCollections([]pbclient.Collection{ownerScoped("notes")}, nil)
	if r.Blocked || len(r.Findings) != 0 {
		t.Fatalf("owner-scoped collection should be clean, got %+v", r)
	}
	if !r.OK {
		t.Fatalf("expected OK report")
	}
}

func TestAudit_CustomRuleSemanticsRemainAgentOwned(t *testing.T) {
	cols := []pbclient.Collection{
		{
			Name:       "users",
			Type:       "auth",
			Fields:     []pbclient.Field{{Name: "is_admin", Type: "bool"}},
			UpdateRule: rule(`team = @request.auth.team`),
			ManageRule: rule(`@request.auth.is_admin = true`),
		},
		{
			Name:     "reports",
			Type:     "base",
			ListRule: rule(`published = true || @request.auth.is_admin = true`),
		},
	}
	r := auditCollections(cols, nil)
	if r.Blocked || len(r.Findings) != 0 {
		t.Fatalf("custom rule semantics belong to the agent permission matrix, got %+v", r)
	}
}

func TestRenderPbAuditExplainsStaticGateBoundary(t *testing.T) {
	text := renderPbAudit(auditReport{OK: true})
	if !strings.Contains(text, "静态门禁不解释自定义权限表达式") ||
		!strings.Contains(text, "PocketBase Skill") {
		t.Fatalf("audit output must direct the agent to the permission matrix: %q", text)
	}
}

func TestAudit_NullRulesAreLockedAndSafe(t *testing.T) {
	// nil rules = locked (superuser only). Safe deny, must NOT be flagged.
	c := pbclient.Collection{Name: "secret", Type: "base"}
	r := auditCollections([]pbclient.Collection{c}, nil)
	if r.Blocked || len(r.Findings) != 0 {
		t.Fatalf("null(locked) rules must be clean, got %+v", r)
	}
}

func TestAudit_PublicReadIsBlocked(t *testing.T) {
	c := ownerScoped("notes")
	c.ListRule = rule("") // public read
	r := auditCollections([]pbclient.Collection{c}, nil)
	if !r.Blocked || !hasFinding(r, "notes", "block") {
		t.Fatalf("public read should block, got %+v", r)
	}
}

func TestAudit_PublicWriteIsBlocked(t *testing.T) {
	c := ownerScoped("notes")
	c.CreateRule = rule("") // public write
	r := auditCollections([]pbclient.Collection{c}, nil)
	if !r.Blocked {
		t.Fatalf("public write should block, got %+v", r)
	}
}

func TestAudit_AnyAuthUpdateAndDeleteAreBlocked(t *testing.T) {
	for _, mutation := range []string{"update", "delete"} {
		t.Run(mutation, func(t *testing.T) {
			c := ownerScoped("notes")
			if mutation == "update" {
				c.UpdateRule = rule(`@request.auth.id != ""`)
			} else {
				c.DeleteRule = rule(`@request.auth.id != ""`)
			}
			r := auditCollections([]pbclient.Collection{c}, nil)
			if !r.Blocked {
				t.Fatalf("any-auth %s should block, got %+v", mutation, r)
			}
			found := false
			for _, finding := range r.Findings {
				if finding.Rule == mutation && finding.Severity == "block" {
					found = true
				}
			}
			if !found {
				t.Fatalf("missing block finding for %s: %+v", mutation, r)
			}
		})
	}
}

func TestAudit_PublicSubmitIntentAllowsCreateButNotRead(t *testing.T) {
	c := pbclient.Collection{
		Name:       "feedback",
		Type:       "base",
		CreateRule: rule(""), // anonymous create — allowed only with --public
		ListRule:   rule(""), // but public read must still block
	}
	r := auditCollections([]pbclient.Collection{c}, []string{"feedback"})
	if !r.Blocked {
		t.Fatalf("public read must still block even for public-submit form, got %+v", r)
	}
	// the create finding should be a warn (allowed), not a block
	for _, f := range r.Findings {
		if f.Rule == "create" && f.Severity == "block" {
			t.Fatalf("declared public-submit create should be warn, not block: %+v", f)
		}
	}
}

func TestAudit_PublicSubmitCleanWhenReadLocked(t *testing.T) {
	c := pbclient.Collection{
		Name:       "feedback",
		Type:       "base",
		CreateRule: rule(""), // anonymous create, declared
		// list/view/update/delete nil = locked (safe)
	}
	r := auditCollections([]pbclient.Collection{c}, []string{"feedback"})
	if r.Blocked {
		t.Fatalf("declared public-submit with locked reads should not block, got %+v", r)
	}
}

func TestAudit_AnyAuthReadIsBlocked(t *testing.T) {
	c := ownerScoped("notes")
	c.ListRule = rule(`@request.auth.id != ""`) // any logged-in user, no owner scope
	r := auditCollections([]pbclient.Collection{c}, nil)
	if !r.Blocked || !hasFinding(r, "notes", "block") {
		t.Fatalf("any-auth read should block, got %+v", r)
	}
}

func TestAudit_AuthPublicRegistrationBlocked(t *testing.T) {
	c := pbclient.Collection{
		Name:       "appusers",
		Type:       "auth",
		CreateRule: rule(""), // public registration
	}
	r := auditCollections([]pbclient.Collection{c}, nil)
	if !r.Blocked {
		t.Fatalf("auth public registration should block, got %+v", r)
	}
}

func TestAudit_AuthBroadManageRuleBlocked(t *testing.T) {
	c := pbclient.Collection{
		Name:       "appusers",
		Type:       "auth",
		CreateRule: rule(`@request.auth.is_app_admin = true`), // admin-only create (ok)
		ManageRule: rule(`@request.auth.id != ""`),            // any user can manage accounts (bad)
	}
	r := auditCollections([]pbclient.Collection{c}, nil)
	if !r.Blocked || !hasFinding(r, "appusers", "block") {
		t.Fatalf("broad manageRule should block, got %+v", r)
	}
}

func TestAudit_SystemCollectionsSkipped(t *testing.T) {
	// system 表(如 _superusers)整体跳过；view 表的读规则仍要查(见 TestAudit_ViewPublicReadBlocked)
	cols := []pbclient.Collection{
		{Name: "_superusers", Type: "auth", System: true, CreateRule: rule("")},
	}
	r := auditCollections(cols, nil)
	if r.Blocked || len(r.Findings) != 0 {
		t.Fatalf("system collections must be skipped, got %+v", r)
	}
}

func TestParseCollections_ArrayAndWrapped(t *testing.T) {
	arr := []byte(`[{"name":"a","type":"base","fields":[],"listRule":null,"viewRule":null,"createRule":null,"updateRule":null,"deleteRule":null}]`)
	got, err := parseCollections(arr)
	if err != nil || len(got) != 1 || got[0].Name != "a" {
		t.Fatalf("array parse failed: %v %+v", err, got)
	}
	wrapped := []byte(`{"items":[{"name":"b","type":"auth","fields":[],"listRule":null,"viewRule":null,"createRule":null,"updateRule":null,"deleteRule":null,"manageRule":null}]}`)
	got, err = parseCollections(wrapped)
	if err != nil || len(got) != 1 || got[0].Name != "b" {
		t.Fatalf("wrapped parse failed: %v %+v", err, got)
	}
	got, err = parseCollections([]byte(`{"collections":[]}`))
	if err != nil || len(got) != 0 {
		t.Fatalf("empty collections wrapper should be valid: %v %+v", err, got)
	}
}

func TestParseCollectionsRejectsUnrecognizedWrappers(t *testing.T) {
	for _, input := range []string{
		`{"status":401,"message":"Unauthorized"}`,
		`{"items":null}`,
		`{"collections":{"name":"not-an-array"}}`,
		`[{"status":401,"message":"Unauthorized"}]`,
		`[{"name":"notes","type":"unknown"}]`,
		`{"items":[{"name":"","type":"base"}]}`,
		`[{"name":"accounts","type":"auth"}]`,
		`[{"name":"notes","type":"base","listRule":null,"viewRule":null,"createRule":null,"updateRule":null}]`,
		`[{"name":"notes","type":"base","listRule":null,"viewRule":null,"createRule":null,"updateRule":null,"deleteRule":null}]`,
		`[{"name":"notes","type":"base","fields":null,"listRule":null,"viewRule":null,"createRule":null,"updateRule":null,"deleteRule":null}]`,
		`[{"name":"notes","type":"base","fields":[{}],"listRule":null,"viewRule":null,"createRule":null,"updateRule":null,"deleteRule":null}]`,
		`[{"name":"accounts","type":"auth","system":true,"createRule":""}]`,
	} {
		if got, err := parseCollections([]byte(input)); err == nil {
			t.Fatalf("unrecognized schema %s must fail closed, got %+v", input, got)
		}
	}
}

func TestLoadCollectionsRejectsStaleLocalInstance(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(pbStateDir(dir), 0o700); err != nil {
		t.Fatal(err)
	}
	port, err := freeTCPPort()
	if err != nil {
		t.Fatal(err)
	}
	if err := writePBInstance(dir, &pbInstanceState{Port: port, PID: os.Getpid()}); err != nil {
		t.Fatal(err)
	}
	if err := writePBSuperuser(dir, &pbSuperuserCreds{
		Identity: "admin@example.com",
		Password: "must-not-leak",
	}); err != nil {
		t.Fatal(err)
	}
	chdirForTest(t, dir)
	t.Setenv(pbclient.EnvURL, "")
	t.Setenv("POCKETBASE_SUPERUSER_EMAIL", "")
	t.Setenv("POCKETBASE_SUPERUSER_PASSWORD", "")

	_, err = loadCollections(nil, "", "", "")
	typed := client.AsTypedError(err)
	if typed == nil || typed.Kind != client.ErrConfig {
		t.Fatalf("陈旧实例不得自动提供地址或凭据，got %v", err)
	}
}

func TestLoadCollectionsDoesNotSendLocalCredsToExplicitURL(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(pbStateDir(dir), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := writePBInstance(dir, &pbInstanceState{Port: 12345, PID: os.Getpid()}); err != nil {
		t.Fatal(err)
	}
	if err := writePBSuperuser(dir, &pbSuperuserCreds{
		Identity: "admin@example.com",
		Password: "must-not-leak",
	}); err != nil {
		t.Fatal(err)
	}
	chdirForTest(t, dir)
	t.Setenv("POCKETBASE_SUPERUSER_EMAIL", "")
	t.Setenv("POCKETBASE_SUPERUSER_PASSWORD", "")

	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		http.Error(w, "unexpected request", http.StatusUnauthorized)
	}))
	defer server.Close()

	_, err := loadCollections(nil, server.URL, "", "")
	typed := client.AsTypedError(err)
	if typed == nil || typed.Kind != client.ErrConfig {
		t.Fatalf("显式外部地址缺少显式凭据时应报配置错误，got %v", err)
	}
	if requests.Load() != 0 {
		t.Fatal("不得向显式外部地址发送当前项目的本地超管凭据")
	}
}

func TestLoadCollectionsPrefersEnvURLOverRunningLocalInstance(t *testing.T) {
	dir := t.TempDir()
	localPort, err := freeTCPPort()
	if err != nil {
		t.Fatal(err)
	}
	localProc := startFakePBProcess(t, dir, localPort)
	if err := os.MkdirAll(pbStateDir(dir), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := writePBInstance(dir, &pbInstanceState{
		Port: localPort,
		PID:  localProc.Process.Pid,
	}); err != nil {
		t.Fatal(err)
	}
	if err := writePBSuperuser(dir, &pbSuperuserCreds{
		Identity: "local@example.com",
		Password: "local-must-not-leak",
	}); err != nil {
		t.Fatal(err)
	}
	chdirForTest(t, dir)

	var leakedLocalCreds atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/collections/_superusers/auth-with-password":
			body, _ := io.ReadAll(r.Body)
			if strings.Contains(string(body), "local-must-not-leak") {
				leakedLocalCreds.Store(true)
			}
			_, _ = w.Write([]byte(`{"token":"staging-token"}`))
		case "/api/collections":
			_, _ = w.Write([]byte(`{"page":1,"perPage":500,"totalItems":1,"totalPages":1,"items":[{"name":"staging","type":"base"}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	t.Setenv(pbclient.EnvURL, server.URL)
	t.Setenv("POCKETBASE_SUPERUSER_EMAIL", "staging@example.com")
	t.Setenv("POCKETBASE_SUPERUSER_PASSWORD", "staging-secret")

	cols, err := loadCollections(nil, "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(cols) != 1 || cols[0].Name != "staging" {
		t.Fatalf("应审计 POCKETBASE_URL 指向的实例，got %+v", cols)
	}
	if leakedLocalCreds.Load() {
		t.Fatal("POCKETBASE_URL 指向其它实例时不得发送本地凭据")
	}
}

func TestPocketBaseCommandKeepsDocumentedDBAlias(t *testing.T) {
	cmd := newPbCmd()
	for _, alias := range cmd.Aliases {
		if alias == "db" {
			return
		}
	}
	t.Fatalf("aliases = %v, want db", cmd.Aliases)
}

func TestPocketBasePublicFlagAttestsRateLimiting(t *testing.T) {
	cmd := newPbAuditCmd()
	flag := cmd.Flag("public")
	if flag == nil || !strings.Contains(flag.Usage, "已配置限流") {
		t.Fatalf("--public usage must require rate-limit attestation, got %+v", flag)
	}
	if !strings.Contains(cmd.Long, "限流已生效") {
		t.Fatalf("audit help must explain rate-limit attestation: %s", cmd.Long)
	}
}

func TestAudit_AuthAnyAuthReadBlocked(t *testing.T) {
	// 账号表"任何登录用户可读"→ 泄露他人账号,应 block(修 Codex P1)
	c := pbclient.Collection{Name: "appusers", Type: "auth", ListRule: rule(`@request.auth.id != ""`)}
	r := auditCollections([]pbclient.Collection{c}, nil)
	if !r.Blocked || !hasFinding(r, "appusers", "block") {
		t.Fatalf("auth 表 any-auth 读应 block, got %+v", r)
	}
}

func TestAudit_SensitiveFieldAnyAuthReadBlocked(t *testing.T) {
	// 带 api_key 的业务表 + 宽读规则 → 泄露密钥,应 block(修 Codex P1)
	c := pbclient.Collection{Name: "keys", Type: "base",
		Fields:   []pbclient.Field{{Name: "api_key", Type: "text"}, {Name: "owner", Type: "text"}},
		ListRule: rule(`@request.auth.id != ""`)}
	r := auditCollections([]pbclient.Collection{c}, nil)
	if !r.Blocked {
		t.Fatalf("含敏感字段的 any-auth 读应 block, got %+v", r)
	}
}

func TestAudit_PlainAnyAuthReadBlocked(t *testing.T) {
	// 普通业务表 + 宽读同样会跨用户泄露，必须 block。
	c := pbclient.Collection{Name: "posts", Type: "base",
		Fields:   []pbclient.Field{{Name: "title", Type: "text"}},
		ListRule: rule(`@request.auth.id != ""`)}
	r := auditCollections([]pbclient.Collection{c}, nil)
	if !r.Blocked || !hasFinding(r, "posts", "block") {
		t.Fatalf("普通表 any-auth 读应 block, got %+v", r)
	}
}

func TestAudit_ViewPublicReadBlocked(t *testing.T) {
	// view 表也有读规则:公开可读的 view 应被拦(修 Codex:view 不能整体跳过)
	c := pbclient.Collection{Name: "report", Type: "view", ListRule: rule("")}
	r := auditCollections([]pbclient.Collection{c}, nil)
	if !r.Blocked {
		t.Fatalf("view 表公开读应 block, got %+v", r)
	}
}

func TestAudit_UnprotectedFileOnPrivateBlocked(t *testing.T) {
	// 私有(owner 限定)记录却有未保护文件字段 → 文件可被 URL 直接下载,应 block
	c := pbclient.Collection{Name: "orders", Type: "base",
		Fields:   []pbclient.Field{{Name: "receipt", Type: "file", Protected: false}},
		ListRule: rule(`owner = @request.auth.id`), ViewRule: rule(`owner = @request.auth.id`)}
	r := auditCollections([]pbclient.Collection{c}, nil)
	if !r.Blocked {
		t.Fatalf("私有记录的未保护文件应 block, got %+v", r)
	}
}

func TestAudit_ProtectedFileClean(t *testing.T) {
	c := pbclient.Collection{Name: "orders", Type: "base",
		Fields:   []pbclient.Field{{Name: "receipt", Type: "file", Protected: true}},
		ListRule: rule(`owner = @request.auth.id`), ViewRule: rule(`owner = @request.auth.id`),
		CreateRule: rule(`@request.auth.id != "" && @request.body.owner = @request.auth.id`),
		UpdateRule: rule(`owner = @request.auth.id && @request.body.owner = @request.auth.id`),
		DeleteRule: rule(`owner = @request.auth.id`)}
	r := auditCollections([]pbclient.Collection{c}, nil)
	if r.Blocked {
		t.Fatalf("protected 文件 + owner 限定应通过, got %+v", r)
	}
}

func TestAudit_AuthPublicRegistrationNotBypassedByPublicFlag(t *testing.T) {
	// 对 auth 表传 --public 不该放行公开注册(--public 只针对表单提交)
	c := pbclient.Collection{Name: "users", Type: "auth", CreateRule: rule("")}
	r := auditCollections([]pbclient.Collection{c}, []string{"users"})
	if !r.Blocked {
		t.Fatalf("auth 表公开注册即使 --public 也应 block, got %+v", r)
	}
}
