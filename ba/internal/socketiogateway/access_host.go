package socketiogateway

import (
	"encoding/json"
	"net/http"
	"net/netip"
	"strconv"
	"strings"

	"golang.org/x/net/idna"
)

var accessHostIDNA = idna.New(idna.MapForLookup(), idna.Transitional(true), idna.StrictDomainName(false), idna.CheckHyphens(false), idna.BidiRule())

// Use the same three headers as the old Python bridge. Origin and forwarded
// port are deliberately absent from this contract.
func sessionAccessHost(req *http.Request) json.RawMessage {
	first := func(value string) string {
		value, _, _ = strings.Cut(value, ",")
		return strings.TrimSpace(value)
	}
	value := first(req.Header.Get("X-Forwarded-Host"))
	if value == "" {
		value = first(req.Host)
	}
	if value == "" || strings.ContainsAny(value, "/?#@\\\r\n\t") {
		return nil
	}

	host, port := value, ""
	if strings.HasPrefix(value, "[") {
		ip, suffix, found := strings.Cut(value[1:], "]")
		address, err := netip.ParseAddr(ip)
		if !found || err != nil || !address.Is6() {
			return nil
		}
		if suffix != "" {
			if !strings.HasPrefix(suffix, ":") {
				return nil
			}
			port = suffix[1:]
		}
		addressText, zone, scoped := strings.Cut(ip, "%")
		host = "[" + strings.ToLower(addressText)
		if scoped {
			if strings.Contains(zone, "%") {
				return nil
			}
			host += "%" + zone
		}
		host += "]"
	} else {
		host, port, _ = strings.Cut(value, ":")
		if strings.IndexFunc(host, func(r rune) bool { return r > 127 }) >= 0 {
			normalized, err := accessHostIDNA.ToASCII(host)
			if err != nil {
				return nil
			}
			host = normalized
		} else {
			host = strings.ToLower(host)
		}
		labels := strings.Split(strings.TrimSuffix(host, "."), ".")
		for _, label := range labels {
			if len(label) == 0 || len(label) > 63 {
				return nil
			}
		}
		for _, char := range host {
			if !(char >= 'a' && char <= 'z' || char >= '0' && char <= '9' || strings.ContainsRune("._-", char)) {
				return nil
			}
		}
	}

	scheme := first(req.Header.Get("X-Forwarded-Proto"))
	if scheme != "https" {
		scheme = "http"
	}
	accessHost := struct {
		Scheme string `json:"scheme"`
		Host   string `json:"host"`
		Port   *int   `json:"port"`
	}{Scheme: scheme, Host: host}
	if port != "" {
		number, err := strconv.ParseUint(port, 10, 16)
		if err != nil {
			return nil
		}
		parsed := int(number)
		accessHost.Port = &parsed
	}
	raw, _ := json.Marshal(accessHost)
	return raw
}
