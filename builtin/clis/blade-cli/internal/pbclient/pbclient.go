// Package pbclient is a thin REST client for a per-app PocketBase backend.
//
// It talks directly to a PocketBase instance (not the Blade server): the base URL
// comes from POCKETBASE_URL (resolved per project by the platform) or an explicit
// override. Used by the `blade db` command group.
package pbclient

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

// EnvURL is the environment variable carrying the per-app PocketBase base URL.
const EnvURL = "POCKETBASE_URL"

// Rule mirrors a PocketBase API rule. PocketBase distinguishes three states that
// have very different security meaning (verified on v0.39.7, see spike report §d):
//
//	nil ............ locked: only superusers (safe deny)
//	"" ............. public: anyone (dangerous for business tables)
//	"<expr>" ....... conditional filter
//
// Keeping it a *string preserves the nil-vs-empty distinction from JSON.
type Rule = *string

// Field is a minimal view of a collection field.
// Protected 仅对 file 字段有意义：false 时文件可被 URL 直接下载（绕过记录规则）。
type Field struct {
	Name      string `json:"name"`
	Type      string `json:"type"`
	Protected bool   `json:"protected"`
}

// Collection is a minimal view of a PocketBase collection for audit/schema work.
type Collection struct {
	Name       string  `json:"name"`
	Type       string  `json:"type"` // base | auth | view
	System     bool    `json:"system"`
	Fields     []Field `json:"fields"`
	ListRule   Rule    `json:"listRule"`
	ViewRule   Rule    `json:"viewRule"`
	CreateRule Rule    `json:"createRule"`
	UpdateRule Rule    `json:"updateRule"`
	DeleteRule Rule    `json:"deleteRule"`
	ManageRule Rule    `json:"manageRule"` // auth collections only
}

// Client is a thin PocketBase REST client.
type Client struct {
	BaseURL string
	token   string
	http    *http.Client
}

// New builds a client. baseURL falls back to POCKETBASE_URL when empty.
func New(baseURL string) (*Client, error) {
	url := strings.TrimSpace(baseURL)
	if url == "" {
		url = strings.TrimSpace(os.Getenv(EnvURL))
	}
	if url == "" {
		return nil, fmt.Errorf("缺少 PocketBase 地址：设置 %s 或用 --pb-url 指定", EnvURL)
	}
	return &Client{
		BaseURL: strings.TrimRight(url, "/"),
		http:    &http.Client{Timeout: 30 * time.Second},
	}, nil
}

// AuthSuperuser authenticates as a superuser and stores the token for later calls.
func (c *Client) AuthSuperuser(identity, password string) error {
	body := map[string]string{"identity": identity, "password": password}
	var out struct {
		Token string `json:"token"`
	}
	if err := c.do(http.MethodPost, "/api/collections/_superusers/auth-with-password", body, &out); err != nil {
		return err
	}
	if out.Token == "" {
		return fmt.Errorf("PocketBase 鉴权失败：未返回 token")
	}
	c.token = out.Token
	return nil
}

// collectionsPage is the paginated shape returned by GET /api/collections.
type collectionsPage struct {
	Page       int          `json:"page"`
	PerPage    int          `json:"perPage"`
	TotalItems int          `json:"totalItems"`
	TotalPages int          `json:"totalPages"`
	Items      []Collection `json:"items"`
}

// ListCollections returns all collections from the running instance.
func (c *Client) ListCollections() ([]Collection, error) {
	const perPage = 500
	var all []Collection
	for pageNumber := 1; ; pageNumber++ {
		var page collectionsPage
		path := fmt.Sprintf("/api/collections?page=%d&perPage=%d", pageNumber, perPage)
		if err := c.do(http.MethodGet, path, nil, &page); err != nil {
			return nil, err
		}
		if page.Page != pageNumber {
			return nil, fmt.Errorf(
				"PocketBase collection 分页响应无效：请求第 %d 页，返回第 %d 页",
				pageNumber,
				page.Page,
			)
		}
		if page.TotalPages == 0 {
			if len(page.Items) != 0 || page.TotalItems != 0 {
				return nil, fmt.Errorf("PocketBase collection 分页元数据不完整")
			}
			return all, nil
		}
		if page.TotalPages < pageNumber {
			return nil, fmt.Errorf(
				"PocketBase collection 分页响应无效：总页数 %d，小于当前页 %d",
				page.TotalPages,
				pageNumber,
			)
		}
		all = append(all, page.Items...)
		if pageNumber == page.TotalPages {
			return all, nil
		}
	}
}

// CreateBackup asks the running instance to produce an online consistent backup.
// Note (spike §b): the archive lands inside pb_data/backups on the instance; the
// caller is responsible for copying it to a volume-external rollback area.
func (c *Client) CreateBackup(name string) error {
	return c.do(http.MethodPost, "/api/backups", map[string]string{"name": name}, nil)
}

// Health returns nil when the instance answers its health probe.
func (c *Client) Health() error {
	return c.do(http.MethodGet, "/api/health", nil, nil)
}

// Token returns the superuser token stored by AuthSuperuser (empty if not authed).
func (c *Client) Token() string { return c.token }

func (c *Client) do(method, path string, body, out any) error {
	var reader io.Reader
	if body != nil {
		buf, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(buf)
	}
	req, err := http.NewRequest(method, c.BaseURL+path, reader)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return fmt.Errorf("连接 PocketBase 失败：%w", err)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 400 {
		return fmt.Errorf("PocketBase 返回 %d：%s", resp.StatusCode, strings.TrimSpace(string(data)))
	}
	if out != nil && len(data) > 0 {
		if err := json.Unmarshal(data, out); err != nil {
			return fmt.Errorf("解析 PocketBase 响应失败：%w", err)
		}
	}
	return nil
}
