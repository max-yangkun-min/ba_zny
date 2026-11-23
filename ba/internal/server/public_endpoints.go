package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"golang.org/x/net/idna"
)

const publicEndpointsPath = "/config.json"
const publicEndpointsFile = "/etc/blade/endpoints.json"

func publicEndpointsHandler(path string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		document, err := loadPublicEndpoints(path)
		if err != nil {
			writeJSONError(w, http.StatusInternalServerError, "公开端点配置无效："+err.Error())
			return
		}
		writeJSON(w, http.StatusOK, document)
	})
}

func loadPublicEndpoints(path string) (map[string]any, error) {
	var document map[string]any
	info, err := os.Stat(path)
	switch {
	case err == nil && info.Mode().IsRegular():
		raw, err := os.ReadFile(path)
		decoder := json.NewDecoder(bytes.NewReader(raw))
		decoder.UseNumber()
		if err != nil || !utf8.Valid(raw) || !json.Valid(raw) || decoder.Decode(&document) != nil || document == nil {
			return nil, errors.New("无法读取公开端点配置或文件格式无效")
		}
	case err != nil && !errors.Is(err, os.ErrNotExist):
		return nil, errors.New("无法读取公开端点配置")
	case strings.EqualFold(strings.TrimSpace(os.Getenv("BLADE_ENV")), "production"):
		return nil, errors.New("生产环境缺少公开端点配置文件")
	default:
		services := map[string]any{}
		// Match the browser-visible development projection in service_endpoints.py.
		for _, service := range []struct{ name, env string }{
			{"os", serviceEnvOS}, {"hub", serviceEnvHub}, {"agent", "BLADE_SERVICE_AGENT_URL"},
			{"oauth", "BLADE_SERVICE_OAUTH_URL"}, {"llmGateway", "BLADE_SERVICE_LLM_GATEWAY_URL"},
			{"gitea", "BLADE_SERVICE_GITEA_URL"}, {"tile", "BLADE_SERVICE_TILE_URL"},
		} {
			if value := normalizePublicEndpoint(os.Getenv(service.env)); value != "" {
				services[service.name] = value
			}
		}
		document = map[string]any{"services": services}
	}

	services, ok := document["services"].(map[string]any)
	if !ok {
		return nil, errors.New("services 必须是对象")
	}
	for name, value := range services {
		raw, ok := value.(string)
		normalized := normalizePublicEndpoint(raw)
		if !ok || !validPublicEndpoint(normalized, name == "agent") {
			// The value and the parser error could contain a credential.
			return nil, errors.New("services 中的服务地址无效")
		}
		services[name] = normalized
	}
	return document, nil
}

func normalizePublicEndpoint(value string) string {
	return strings.TrimRight(strings.TrimSpace(value), "/")
}

var endpointHostname = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)

// Match the browser hostname checks and the legacy IDNA round trip used by Python.
var endpointIDNA = idna.New(idna.MapForLookup(), idna.StrictDomainName(false),
	idna.CheckHyphens(false), idna.Transitional(true), idna.BidiRule())

var numericHostnameLabel = regexp.MustCompile(`^[0-9]+$`)

func validPublicEndpoint(value string, originOnly bool) bool {
	if strings.ContainsAny(value, "\\?#") || strings.IndexFunc(value, func(r rune) bool {
		return r < 0x20 || r == 0x7f
	}) >= 0 {
		return false
	}
	scheme, rest, ok := strings.Cut(value, "://")
	if !ok || (!strings.EqualFold(scheme, "http") && !strings.EqualFold(scheme, "https")) {
		return false
	}
	authority, _, hasPath := strings.Cut(rest, "/")
	if originOnly && hasPath {
		return false
	}
	// Validate only the authority. The browser can escape a path when using
	// this URL, and Python preserves those path bytes in the response.
	if !strings.HasPrefix(authority, "[") && strings.Contains(authority, "%") {
		return false
	}
	parsed, err := url.Parse(scheme + "://" + authority)
	if err != nil || parsed.User != nil || parsed.Host == "" {
		return false
	}
	if port := parsed.Port(); port != "" {
		if _, err := strconv.ParseUint(port, 10, 16); err != nil {
			return false
		}
	}
	host := parsed.Hostname()
	if strings.HasPrefix(parsed.Host, "[") {
		ip, err := netip.ParseAddr(host)
		return err == nil && ip.Is6()
	}
	ascii, err := endpointIDNA.ToASCII(host)
	if err != nil || !endpointHostname.MatchString(ascii) {
		return false
	}
	labels := strings.Split(strings.TrimSuffix(ascii, "."), ".")
	if numericHostnameLabel.MatchString(labels[len(labels)-1]) {
		ip, err := netip.ParseAddr(ascii)
		return err == nil && ip.Is4() && ip.String() == ascii
	}
	for _, label := range labels {
		if len(label) == 0 || len(label) > 63 {
			return false
		}
		if strings.HasPrefix(strings.ToLower(label), "xn--") {
			decoded, err := idna.ToUnicode(strings.ToLower(label))
			if err != nil {
				return false
			}
			encoded, err := endpointIDNA.ToASCII(decoded)
			if err != nil || !strings.EqualFold(encoded, label) {
				return false
			}
		}
	}
	return true
}
