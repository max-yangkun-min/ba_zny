package server

import (
	"bytes"
	"crypto/tls"
	"io"
	"net"
	"net/http"
	"strconv"
	"time"
	"unicode/utf8"
)

// insecureLoopbackTransport talks to sandbox ports on this machine only. Its
// settings are deliberate rather than defaults:
//
//   - no certificate verification: an application that terminates TLS presents
//     a certificate for its public name, which can never match 127.0.0.1
//   - no proxy from the environment: a shell proxy must not capture this
//   - no response header timeout: previews hold long-lived streams open
func insecureLoopbackTransport() http.RoundTripper {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.TLSClientConfig = &tls.Config{InsecureSkipVerify: true} // #nosec G402 -- loopback target, see above
	transport.DialContext = (&net.Dialer{Timeout: 5 * time.Second}).DialContext
	transport.ResponseHeaderTimeout = 0
	transport.MaxIdleConnsPerHost = 128
	transport.MaxConnsPerHost = 512
	return transport
}

// modifyResponse applies the response half of the contract: the platform's
// header and cookie rules, and the preview notice.
func (p *SandboxPortProxy) modifyResponse(original *http.Request, injectTip bool) func(*http.Response) error {
	return func(response *http.Response) error {
		appCookies := response.Header.Values("Set-Cookie")
		// Python drops every Set-Cookie and then re-adds only the application's
		// own. Doing the same here keeps one rule in one place.
		response.Header.Del("Set-Cookie")
		// Not hop-by-hop by RFC, but Python removes them, and this gateway
		// answers as the same origin the viewer sees.
		response.Header.Del("Date")
		response.Header.Del("Server")

		if injectTip && response.StatusCode == http.StatusOK {
			if err := p.injectPreviewTip(response); err != nil {
				return err
			}
		}
		for _, cookie := range appCookies {
			if p.isPlatformCookie(cookie) || setsCookieDomain(cookie) {
				continue
			}
			response.Header.Add("Set-Cookie", cookie)
		}
		return nil
	}
}

// maxPreviewTipBody bounds the buffering the notice requires. A larger HTML
// document is streamed untouched rather than held in memory.
const maxPreviewTipBody = 8 << 20

// injectPreviewTip puts the preview notice into an HTML page. It is idempotent:
// a page that already carries the marker is left alone, so a proxy chain or a
// re-entrant request cannot stack notices.
func (p *SandboxPortProxy) injectPreviewTip(response *http.Response) error {
	peek, err := io.ReadAll(io.LimitReader(response.Body, maxPreviewTipBody+1))
	if err != nil {
		response.Body.Close()
		return err
	}
	if len(peek) > maxPreviewTipBody || !looksLikeHTML(peek) {
		// Put the bytes back and let the stream continue untouched.
		response.Body = struct {
			io.Reader
			io.Closer
		}{io.MultiReader(bytes.NewReader(peek), response.Body), response.Body}
		return nil
	}
	response.Body.Close()
	body := injectPreviewTipInto(peek)
	response.Body = io.NopCloser(bytes.NewReader(body))
	response.ContentLength = int64(len(body))
	response.Header.Set("Content-Length", strconv.Itoa(len(body)))
	response.Header.Del("Content-Encoding")
	response.Header.Del("Etag")
	response.Header.Del("Last-Modified")
	response.Header.Set("Content-Type", "text/html; charset=utf-8")
	response.Header.Set("Cache-Control", "no-store")
	return nil
}

func looksLikeHTML(content []byte) bool {
	sample := content
	if len(sample) > 4096 {
		sample = sample[:4096]
	}
	sample = bytes.TrimLeft(sample, "\xef\xbb\xbf \t\r\n")
	// Python decodes the sample as UTF-8 and treats a decode failure as "not
	// HTML". Keeping that rule matters beyond equivalence: the notice carries
	// Chinese text and the rewritten response declares charset=utf-8, so
	// injecting into a GBK page would corrupt the whole document rather than
	// just add a banner.
	if !utf8.Valid(sample) {
		return false
	}
	lower := bytes.ToLower(sample)
	for _, prefix := range [][]byte{[]byte("<!doctype html"), []byte("<html"), []byte("<head"), []byte("<body")} {
		if bytes.HasPrefix(lower, prefix) {
			return true
		}
	}
	return false
}

func injectPreviewTipInto(content []byte) []byte {
	lower := bytes.ToLower(content)
	if bytes.Contains(lower, []byte(`data-blade-preview-tip="1"`)) {
		return content
	}
	position := bytes.LastIndex(lower, []byte("</body>"))
	if position < 0 {
		position = bytes.LastIndex(lower, []byte("</html>"))
	}
	if position < 0 {
		position = len(content)
	}
	out := make([]byte, 0, len(content)+len(previewTipScript))
	out = append(out, content[:position]...)
	out = append(out, previewTipScript...)
	out = append(out, content[position:]...)
	return out
}
