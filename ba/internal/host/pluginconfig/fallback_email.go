package pluginconfig

// Platform mail is server-owned: neither its frozen payload nor provider key is
// invocation configuration. Only public identity and receipts cross MCP.
import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/mail"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
)

const FallbackEmailName = "connector.builtin.fallback-email"
const EmailDomain = "agent-mail.bladeai.site"
const EmailFooter = "本邮件由 bladeai.com.cn 的智能体根据用户要求发送，内容不代表 bladeai.com.cn 官方立场。"
const EmailAttachmentLimit = 20 << 20

var emailBodyEnd = regexp.MustCompile(`(?i)</body\s*>`)

type EmailAttachment struct {
	Filename    string `json:"filename"`
	Content     string `json:"content"`
	ContentType string `json:"content_type"`
}
type EmailInput struct {
	RequestID string   `json:"request_id"`
	To        []string `json:"to"`
	Subject   string   `json:"subject"`
	Body      string   `json:"body"`
	HTML      *string  `json:"html,omitempty"`
}
type EmailSettings struct {
	Enabled bool   `json:"enabled"`
	APIKey  string `json:"api_key"`
}
type EmailConfiguration struct {
	Enabled       bool   `json:"enabled"`
	KeyConfigured bool   `json:"key_configured"`
	Domain        string `json:"domain"`
}
type emailPayload struct {
	APIKey  string         `json:"api_key"`
	Key     string         `json:"key"`
	Message map[string]any `json:"message"`
}
type emailRow struct {
	Digest, Payload, Status string
	Created                 int64
	Provider                sql.NullString
}
type EmailService struct {
	Store    *Store
	HTTP     *http.Client
	Endpoint string
	Now      func() time.Time
}

func (s *EmailService) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}
func emailSettingsIdentity() Identity {
	return Identity{OrgID: "__platform__", UserID: "__platform__", Admin: true}
}
func (s *EmailService) settings(ctx context.Context) (EmailSettings, error) {
	v, e := s.Store.load(ctx, emailSettingsIdentity(), FallbackEmailName, "global")
	if e != nil {
		return EmailSettings{}, e
	}
	enabled, _ := v.Values["enabled"].(bool)
	key, _ := v.Values["api_key"].(string)
	return EmailSettings{enabled, key}, nil
}
func (s *EmailService) Configuration(ctx context.Context) (EmailConfiguration, error) {
	v, e := s.settings(ctx)
	return EmailConfiguration{v.Enabled, v.APIKey != "", EmailDomain}, e
}
func (s *EmailService) Configure(ctx context.Context, enabled bool, key *string) (EmailConfiguration, error) {
	v, e := s.settings(ctx)
	if e != nil {
		return EmailConfiguration{}, e
	}
	v.Enabled = enabled
	if key != nil {
		v.APIKey = strings.TrimSpace(*key)
	}
	if enabled && v.APIKey == "" {
		return EmailConfiguration{}, errors.New("请先填写邮件服务密钥")
	}
	_, aad, _ := address(emailSettingsIdentity(), FallbackEmailName, "global")
	raw, _ := json.Marshal(v)
	ciphertext, e := s.Store.Keys.encrypt(raw, aad)
	if e != nil {
		return EmailConfiguration{}, e
	}
	_, e = s.Store.DB.ExecContext(ctx, `INSERT INTO plugin_configuration(org_id,owner_id,plugin_id,scope,ciphertext,revision,status) VALUES('__platform__','__platform__',$1,'global',$2,1,'ready') ON CONFLICT(org_id,owner_id,plugin_id,scope) DO UPDATE SET ciphertext=excluded.ciphertext,revision=plugin_configuration.revision+1`, FallbackEmailName, ciphertext)
	return EmailConfiguration{v.Enabled, v.APIKey != "", EmailDomain}, e
}
func (s *EmailService) Available(ctx context.Context) bool {
	if s == nil || s.Store == nil {
		return false
	}
	c, e := s.Configuration(ctx)
	return e == nil && c.Enabled && c.KeyConfigured
}
func (s *EmailService) Identity(ctx context.Context, owner string) (map[string]any, error) {
	if owner == "" {
		return nil, ErrForbidden
	}
	var nonce [8]byte
	if _, e := rand.Read(nonce[:]); e != nil {
		return nil, e
	}
	address := "agent-" + hex.EncodeToString(nonce[:]) + "@" + EmailDomain
	_, e := s.Store.DB.ExecContext(ctx, `INSERT INTO fallback_email_identity(owner_id,address) VALUES($1,$2) ON CONFLICT(owner_id) DO NOTHING`, owner, address)
	if e != nil {
		return nil, e
	}
	e = s.Store.DB.QueryRowContext(ctx, `SELECT address FROM fallback_email_identity WHERE owner_id=$1`, owner).Scan(&address)
	if e != nil {
		return nil, e
	}
	var profile sql.NullString
	if e = s.Store.DB.QueryRowContext(ctx, `SELECT display_name FROM users WHERE id=$1`, owner).Scan(&profile); e != nil {
		return nil, e
	}
	clean := strings.Map(func(r rune) rune {
		if strings.ContainsRune("\r\n<>\"\\", r) {
			return -1
		}
		return r
	}, profile.String)
	name := []rune(strings.TrimSpace(clean))
	if len(name) > 80 {
		name = name[:80]
	}
	label := "我的助手"
	if len(name) > 0 {
		label = string(name) + "的助手"
	}
	return map[string]any{"address": address, "name": label, "receives_replies": false}, nil
}
func (s *EmailService) row(ctx context.Context, owner, request string) (*emailRow, error) {
	r := &emailRow{}
	e := s.Store.DB.QueryRowContext(ctx, `SELECT digest,payload,status,created_at,provider_id FROM fallback_email_delivery WHERE owner_id=$1 AND request_id=$2`, owner, request).Scan(&r.Digest, &r.Payload, &r.Status, &r.Created, &r.Provider)
	if errors.Is(e, sql.ErrNoRows) {
		return nil, nil
	}
	return r, e
}
func emailAAD(owner, request string) []byte {
	b, _ := json.Marshal([]string{FallbackEmailName, owner, request})
	return b
}
func (s *EmailService) payload(owner, request string, r *emailRow) (emailPayload, error) {
	var p emailPayload
	raw, e := s.Store.Keys.decrypt(r.Payload, emailAAD(owner, request))
	if e == nil {
		e = json.Unmarshal(raw, &p)
	}
	return p, e
}
func (s *EmailService) encode(owner, request string, p emailPayload) (string, error) {
	raw, e := json.Marshal(p)
	if e != nil {
		return "", e
	}
	return s.Store.Keys.encrypt(raw, emailAAD(owner, request))
}

func validateEmail(in EmailInput) error {
	if len(in.RequestID) == 0 || len(in.RequestID) > 200 || len(in.To) == 0 || len(in.To) > 10 || strings.TrimSpace(in.Subject) == "" || len(in.Subject) > 2000 || strings.ContainsAny(in.Subject, "\r\n") || len(in.Body) == 0 || len(in.Body) > 256000 || (in.HTML != nil && len(*in.HTML) > 512000) {
		return errors.New("邮件参数无效")
	}
	for _, to := range in.To {
		a, e := mail.ParseAddress(to)
		if e != nil || a.Address != to || strings.ContainsAny(to, "\r\n") {
			return errors.New("收件地址无效")
		}
	}
	return nil
}

// Send requires the caller to hold the account connector dispatch lock through
// completion. sessionmcp serializes this across processes using PG or file locks.
func (s *EmailService) Send(ctx context.Context, owner string, in EmailInput, digest string, attachments func() ([]EmailAttachment, error)) (map[string]any, error) {
	return s.send(ctx, owner, in, digest, false, attachments, func(files []EmailAttachment) (map[string]any, error) { return s.Prepare(ctx, owner, in, files) })
}

// Prepare freezes the actual envelope, footer, HTML and bytes without contacting
// the provider. The host approval adapter owns this snapshot, never the model.
func (s *EmailService) Prepare(ctx context.Context, owner string, in EmailInput, files []EmailAttachment) (map[string]any, error) {
	if err := validateEmail(in); err != nil {
		return nil, err
	}
	if !s.Available(ctx) {
		return nil, errors.New("平台邮箱未启用，请使用可用的本人邮箱")
	}
	identity, e := s.Identity(ctx, owner)
	if e != nil {
		return nil, e
	}
	message := map[string]any{"from": fmt.Sprintf("\"%s\" <%s>", identity["name"], identity["address"]), "to": in.To, "subject": in.Subject, "text": in.Body + "\n\n" + EmailFooter}
	if in.HTML != nil {
		footer := "<p>" + EmailFooter + "</p>"
		if emailBodyEnd.MatchString(*in.HTML) {
			message["html"] = emailBodyEnd.ReplaceAllString(*in.HTML, footer+"</body>")
		} else {
			message["html"] = *in.HTML + "\n" + footer
		}
	}
	if len(files) > 0 {
		message["attachments"] = files
	}
	return message, nil
}

// FrozenMessage preserves the native sender/attachment snapshot when a reliable
// caller retries a request that already reached the platform mail service.
func (s *EmailService) FrozenMessage(ctx context.Context, owner, request string) (map[string]any, string, error) {
	r, e := s.row(ctx, owner, request)
	if e != nil || r == nil {
		return nil, "", e
	}
	p, e := s.payload(owner, request, r)
	return p.Message, r.Digest, e
}

// SendFrozen is called only by the native host adapter after its action gate.
// Provider idempotence uses the frozen message as well as the original input.
func (s *EmailService) SendFrozen(ctx context.Context, owner string, in EmailInput, digest string, message map[string]any) (map[string]any, error) {
	return s.send(ctx, owner, in, digest, true, func() ([]EmailAttachment, error) { return nil, nil }, func([]EmailAttachment) (map[string]any, error) { return message, nil })
}

func (s *EmailService) send(ctx context.Context, owner string, in EmailInput, digest string, keepMessage bool, attachments func() ([]EmailAttachment, error), prepare func([]EmailAttachment) (map[string]any, error)) (map[string]any, error) {
	if owner == "" {
		return nil, ErrForbidden
	}
	if err := validateEmail(in); err != nil {
		return nil, err
	}
	settings, e := s.settings(ctx)
	if e != nil {
		return nil, e
	}
	if !settings.Enabled || settings.APIKey == "" {
		return nil, errors.New("平台邮箱未启用，请使用可用的本人邮箱或联系管理员")
	}
	r, e := s.row(ctx, owner, in.RequestID)
	if e != nil {
		return nil, e
	}
	if r != nil && r.Digest != digest {
		return nil, errors.New("request_id 已用于另一封邮件；修改内容必须使用新 ID")
	}
	if r != nil && r.Provider.Valid {
		return emailAccepted(in.RequestID, r.Provider.String), nil
	}
	if r == nil {
		files, e := attachments()
		if e != nil {
			return nil, e
		}
		message, e := prepare(files)
		if e != nil {
			return nil, e
		}
		p := emailPayload{settings.APIKey, "ba-email/" + uuid.NewString(), message}
		encrypted, e := s.encode(owner, in.RequestID, p)
		if e != nil {
			return nil, e
		}
		_, e = s.Store.DB.ExecContext(ctx, `INSERT INTO fallback_email_delivery(owner_id,request_id,digest,payload,created_at,status) VALUES($1,$2,$3,$4,$5,'prepared') ON CONFLICT(owner_id,request_id) DO NOTHING`, owner, in.RequestID, digest, encrypted, s.now().UnixMilli())
		if e != nil {
			return nil, e
		}
		r, e = s.row(ctx, owner, in.RequestID)
		if e != nil {
			return nil, e
		}
		if r.Digest != digest {
			return nil, errors.New("request_id 已用于另一封邮件")
		}
		if r.Provider.Valid {
			return emailAccepted(in.RequestID, r.Provider.String), nil
		}
	}
	if r.Status == "uncertain" && s.now().UnixMilli()-r.Created >= 23*time.Hour.Milliseconds() {
		if r.Payload != "" {
			_, _ = s.Store.DB.ExecContext(context.WithoutCancel(ctx), `UPDATE fallback_email_delivery SET payload='' WHERE owner_id=$1 AND request_id=$2 AND status='uncertain' AND provider_id IS NULL`, owner, in.RequestID)
		}
		return nil, errors.New("结果待确认且已超过安全重试期限，请人工核查；不要更换 request_id 重发")
	}
	p, e := s.payload(owner, in.RequestID, r)
	if e != nil {
		return nil, e
	}
	if r.Status == "rejected" {
		p.APIKey = settings.APIKey
		p.Key = "ba-email/" + uuid.NewString()
		encrypted, e := s.encode(owner, in.RequestID, p)
		if e != nil {
			return nil, e
		}
		result, e := s.Store.DB.ExecContext(ctx, `UPDATE fallback_email_delivery SET payload=$1,created_at=$2,status='prepared' WHERE owner_id=$3 AND request_id=$4 AND status='rejected' AND payload=$5`, encrypted, s.now().UnixMilli(), owner, in.RequestID, r.Payload)
		if e != nil {
			return nil, e
		}
		n, _ := result.RowsAffected()
		if n == 0 {
			return nil, errors.New("回执已变化，请查询原 request_id 后重试")
		}
		r, e = s.row(ctx, owner, in.RequestID)
		if e != nil {
			return nil, e
		}
	}
	if !s.Available(ctx) {
		return nil, errors.New("平台邮箱已停用")
	}
	// The frozen provider key makes concurrent processes and lost ACKs the same
	// provider operation. Never rotate it after an uncertain outcome.
	if r.Status == "prepared" {
		_, e = s.Store.DB.ExecContext(ctx, `UPDATE fallback_email_delivery SET status='uncertain',created_at=$1 WHERE owner_id=$2 AND request_id=$3 AND status='prepared'`, s.now().UnixMilli(), owner, in.RequestID)
		if e != nil {
			return nil, e
		}
	}
	data, rejected, e := s.request(ctx, "POST", "/emails", p.APIKey, p.Message, p.Key)
	if e != nil {
		if rejected && r.Status == "prepared" { // Only the first unequivocal rejection can release this operation.
			_, saveErr := s.Store.DB.ExecContext(context.WithoutCancel(ctx), `UPDATE fallback_email_delivery SET status='rejected' WHERE owner_id=$1 AND request_id=$2 AND status='uncertain' AND payload=$3`, owner, in.RequestID, r.Payload)
			if saveErr != nil {
				return nil, saveErr
			}
		}
		return nil, e
	}
	provider, _ := data["id"].(string)
	if provider == "" {
		return nil, errors.New("邮件回执无法确认，请查询原 request_id，不要新建 ID 重发")
	}
	saveCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	var retained string
	if keepMessage {
		// Native approvals rebuild their frozen preview on reliable retries.
		// Retain only the encrypted message, never provider credentials or keys.
		retained, e = s.encode(owner, in.RequestID, emailPayload{Message: p.Message})
		if e != nil {
			return emailAccepted(in.RequestID, provider), e
		}
	}
	_, e = s.Store.DB.ExecContext(saveCtx, `UPDATE fallback_email_delivery SET provider_id=$1,payload=$2,status='delivered' WHERE owner_id=$3 AND request_id=$4`, provider, retained, owner, in.RequestID)
	return emailAccepted(in.RequestID, provider), e
}
func emailAccepted(request, provider string) map[string]any {
	return map[string]any{"request_id": request, "email_id": provider, "status": "accepted"}
}
func EmailDigest(value any) string {
	raw, _ := json.Marshal(value)
	d := sha256.Sum256(raw)
	return hex.EncodeToString(d[:])
}
func (s *EmailService) Delivery(ctx context.Context, owner, request string) (map[string]any, error) {
	r, e := s.row(ctx, owner, request)
	if e != nil {
		return nil, e
	}
	if r == nil {
		return nil, errors.New("找不到该邮件记录")
	}
	if !r.Provider.Valid {
		return map[string]any{"request_id": request, "status": r.Status, "message": "结果未知时不要换 ID 重发；rejected 可修正配置后用原 ID 和原参数重试"}, nil
	}
	settings, e := s.settings(ctx)
	if e != nil {
		return nil, e
	}
	if settings.APIKey == "" {
		return nil, errors.New("请管理员配置可查询回执的密钥；不要重新发送")
	}
	data, _, e := s.request(ctx, "GET", "/emails/"+url.PathEscape(r.Provider.String), settings.APIKey, nil, "")
	if e != nil {
		return nil, e
	}
	status, _ := data["last_event"].(string)
	if status == "" {
		status = "accepted"
	}
	return map[string]any{"request_id": request, "email_id": r.Provider.String, "status": status}, nil
}
func (s *EmailService) request(ctx context.Context, method, path, key string, body any, idempotency string) (map[string]any, bool, error) {
	endpoint := s.Endpoint
	if endpoint == "" {
		endpoint = "https://api.resend.com"
	}
	var reader io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		reader = bytes.NewReader(raw)
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	req, e := http.NewRequestWithContext(ctx, method, endpoint+path, reader)
	if e != nil {
		return nil, false, e
	}
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("Content-Type", "application/json")
	if idempotency != "" {
		req.Header.Set("Idempotency-Key", idempotency)
	}
	client := s.HTTP
	if client == nil {
		client = &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	}
	resp, e := client.Do(req)
	if e != nil {
		return nil, false, errors.New("邮件服务暂不可达，结果可能待确认；查询原 request_id，不要新建 ID 重发")
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		rejected := false
		for _, code := range []int{400, 401, 403, 404, 405, 413, 422, 429} {
			if resp.StatusCode == code {
				rejected = true
			}
		}
		return nil, rejected, fmt.Errorf("邮件服务未接受请求（HTTP %d）；查询原回执，明确 rejected 后修正配置可用原 ID 重试", resp.StatusCode)
	}
	var data map[string]any
	e = json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&data)
	if e != nil {
		return nil, false, errors.New("邮件回执无法确认，请查询原 request_id")
	}
	return data, false, nil
}
