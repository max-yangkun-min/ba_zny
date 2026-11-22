package hubclient

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
)

type Client struct {
	baseURL string
	http    *http.Client
}

// FromEnv returns nil when Hub is disabled.
func FromEnv() (*Client, error) {
	raw := strings.TrimSpace(os.Getenv("BLADE_SERVICE_HUB_URL"))
	if raw == "" {
		return nil, nil
	}
	base, err := url.Parse(raw)
	if err != nil || (base.Scheme != "http" && base.Scheme != "https") ||
		base.Hostname() == "" || base.User != nil || base.ForceQuery || base.RawQuery != "" || base.Fragment != "" {
		return nil, errors.New("invalid BLADE_SERVICE_HUB_URL")
	}
	verify := false
	switch strings.ToLower(strings.TrimSpace(os.Getenv("SSL_VERIFY"))) {
	case "true", "1", "yes", "on":
		verify = true
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.TLSClientConfig = &tls.Config{InsecureSkipVerify: !verify}
	return &Client{
		baseURL: strings.TrimRight(base.String(), "/"),
		http: &http.Client{
			Transport: transport,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}, nil
}

type Skill struct {
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	DisplayName string  `json:"display_name"`
	Title       string  `json:"title"`
	Description string  `json:"description"`
	Installed   bool    `json:"is_installed"`
	Score       float64 `json:"score"`
}

func (c *Client) SearchSkills(ctx context.Context, token, query string, limit int) ([]Skill, error) {
	params := url.Values{"q": {query}, "limit": {strconv.Itoa(limit)}}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/api/skills/search?"+params.Encode(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("Hub skill search returned HTTP %d", resp.StatusCode)
	}
	var payload struct {
		Results []Skill `json:"results"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&payload); err != nil {
		return nil, err
	}
	return payload.Results, nil
}

const MaxDownload = 50 << 20

type HTTPError struct{ Status int }

func (e *HTTPError) Error() string { return fmt.Sprintf("Hub returned HTTP %d", e.Status) }

type InstalledItem struct {
	Kind   string `json:"-"`
	Name   string `json:"name"`
	Digest string `json:"digest"`
}

func (c *Client) Identity() string { return c.baseURL }

func (c *Client) Installed(ctx context.Context, token string) ([]InstalledItem, error) {
	body, err := c.get(ctx, token, "/api/registry/installed", 4<<20)
	if err != nil {
		return nil, err
	}
	var value *struct {
		Hooks   []InstalledItem `json:"hooks"`
		Plugins []InstalledItem `json:"plugins"`
	}
	if err := json.Unmarshal(body, &value); err != nil || value == nil {
		return nil, errors.New("invalid Hub installed manifest")
	}
	for i := range value.Hooks {
		value.Hooks[i].Kind = "hooks"
	}
	for i := range value.Plugins {
		value.Plugins[i].Kind = "plugins"
	}
	return append(value.Hooks, value.Plugins...), nil
}

func ValidName(name string) bool {
	if name == "" || len(name) > 128 || strings.Contains(name, "..") || !asciiAlnum(rune(name[0])) {
		return false
	}
	return strings.IndexFunc(name, func(r rune) bool {
		return !asciiAlnum(r) && r != '-' && r != '_' && r != '.'
	}) == -1
}

func asciiAlnum(r rune) bool {
	return r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9'
}

func (c *Client) Download(ctx context.Context, token, kind, name string) ([]byte, error) {
	if (kind != "hooks" && kind != "plugins") || !ValidName(name) {
		return nil, errors.New("invalid Hub package path")
	}
	return c.get(ctx, token, "/api/"+kind+"/"+name+"/download", MaxDownload)
}

func (c *Client) get(ctx context.Context, token, path string, limit int64) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+path, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, &HTTPError{Status: resp.StatusCode}
	}
	if resp.ContentLength > limit {
		return nil, errors.New("Hub response exceeds size limit")
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if int64(len(data)) > limit {
		return nil, errors.New("Hub response exceeds size limit")
	}
	return data, err
}
