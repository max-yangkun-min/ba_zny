//go:build blade_dev

package license

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/sha1" // Existing bdlu2 signing protocol; not a new signature format.
	"encoding/asn1"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"math"
	"math/big"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/decred/dcrd/dcrec/secp256k1/v4"
)

// Public verification key only, identical to Python dev_license_unlock.py.
const unlockPublicKey = `-----BEGIN PUBLIC KEY-----
MFYwEAYHKoZIzj0CAQYFK4EEAAoDQgAE0pJ8MjBA/C/iVJQ+/2nhxQXObJSTUnm/e0GXJ8JdigAu
VHTVItpcsN+W8rRSK09SWvgSWBekf4Tuh3I005bS0Q==
-----END PUBLIC KEY-----`

func devUnlocked(now time.Time) bool {
	if strings.EqualFold(strings.TrimSpace(os.Getenv("BLADE_ENV")), "production") {
		return false
	}
	return verifyUnlock(os.Getenv("BLADE_DEV_LICENSE_UNLOCK"), unlockPublicKey, now)
}

func parseUnlockKey(key string) (*ecdsa.PublicKey, error) {
	block, rest := pem.Decode([]byte(key))
	if block == nil || block.Type != "PUBLIC KEY" || len(bytes.TrimSpace(rest)) != 0 {
		return nil, fmt.Errorf("invalid public key")
	}
	var spki struct {
		Algorithm struct {
			ID    asn1.ObjectIdentifier
			Curve asn1.ObjectIdentifier
		}
		Key asn1.BitString
	}
	rest, err := asn1.Unmarshal(block.Bytes, &spki)
	if err != nil || len(rest) != 0 || !spki.Algorithm.ID.Equal(asn1.ObjectIdentifier{1, 2, 840, 10045, 2, 1}) || !spki.Algorithm.Curve.Equal(asn1.ObjectIdentifier{1, 3, 132, 0, 10}) || spki.Key.BitLength != 520 {
		return nil, fmt.Errorf("invalid secp256k1 key")
	}
	pub, err := secp256k1.ParsePubKey(spki.Key.Bytes)
	if err != nil {
		return nil, err
	}
	return pub.ToECDSA(), nil
}

func verifyUnlock(raw, key string, now time.Time) bool {
	if len(raw) > 65536 {
		return false
	}
	parts := strings.Split(raw, ".")
	if len(parts) != 3 || parts[0] != "bdlu2" {
		return false
	}
	decode := func(s string) ([]byte, error) { return base64.RawURLEncoding.DecodeString(strings.TrimRight(s, "=")) }
	payload, err := decode(parts[1])
	if err != nil {
		return false
	}
	sig, err := decode(parts[2])
	if err != nil || len(sig) != 64 {
		return false
	}
	canonical, value, err := canonicalPayload(payload)
	if err != nil {
		return false
	}
	pub, err := parseUnlockKey(key)
	if err != nil {
		return false
	}
	digest := sha1.Sum(canonical)
	if !ecdsa.Verify(pub, digest[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		return false
	}
	exp, ok := value["exp"].(json.Number)
	if !ok {
		return false
	}
	seconds, err := exp.Float64()
	return err == nil && !math.IsNaN(seconds) && !math.IsInf(seconds, 0) && seconds > float64(now.Unix())+float64(now.Nanosecond())/1e9
}

// Python json.dumps(sort_keys=True, separators=(',', ':'), ensure_ascii=False).
// Preserve arbitrary precision integers; floats follow Python's repr thresholds,
// including .0, -0.0 and two-digit signed scientific exponents.
func canonicalPayload(raw []byte) ([]byte, map[string]any, error) {
	if !utf8.Valid(raw) || !validSurrogates(raw) {
		return nil, nil, fmt.Errorf("invalid unicode")
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var object map[string]any
	if err := dec.Decode(&object); err != nil {
		return nil, nil, err
	}
	if object == nil {
		return nil, nil, fmt.Errorf("not an object")
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return nil, nil, fmt.Errorf("trailing JSON")
	}
	var out bytes.Buffer
	if err := writeCanonical(&out, object); err != nil {
		return nil, nil, err
	}
	return out.Bytes(), object, nil
}

func writeCanonical(out *bytes.Buffer, v any) error {
	switch v := v.(type) {
	case nil:
		out.WriteString("null")
	case bool:
		out.WriteString(strconv.FormatBool(v))
	case string:
		writeString(out, v)
	case json.Number:
		s := string(v)
		if !strings.ContainsAny(s, ".eE") {
			n, ok := new(big.Int).SetString(s, 10)
			if !ok {
				return fmt.Errorf("invalid integer")
			}
			out.WriteString(n.String())
			break
		}
		f, err := v.Float64()
		if err != nil || math.IsInf(f, 0) || math.IsNaN(f) {
			return fmt.Errorf("invalid float")
		}
		a := math.Abs(f)
		if a != 0 && (a < 1e-4 || a >= 1e16) {
			out.WriteString(strconv.FormatFloat(f, 'e', -1, 64))
		} else {
			s = strconv.FormatFloat(f, 'f', -1, 64)
			out.WriteString(s)
			if !strings.Contains(s, ".") {
				out.WriteString(".0")
			}
		}
	case []any:
		out.WriteByte('[')
		for i, item := range v {
			if i > 0 {
				out.WriteByte(',')
			}
			if err := writeCanonical(out, item); err != nil {
				return err
			}
		}
		out.WriteByte(']')
	case map[string]any:
		keys := make([]string, 0, len(v))
		for k := range v {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		out.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				out.WriteByte(',')
			}
			writeString(out, k)
			out.WriteByte(':')
			if err := writeCanonical(out, v[k]); err != nil {
				return err
			}
		}
		out.WriteByte('}')
	default:
		return fmt.Errorf("invalid JSON value")
	}
	return nil
}
func writeString(out *bytes.Buffer, s string) {
	out.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"', '\\':
			out.WriteByte('\\')
			out.WriteRune(r)
		case '\b':
			out.WriteString(`\b`)
		case '\f':
			out.WriteString(`\f`)
		case '\n':
			out.WriteString(`\n`)
		case '\r':
			out.WriteString(`\r`)
		case '\t':
			out.WriteString(`\t`)
		default:
			if r < 32 {
				fmt.Fprintf(out, `\u%04x`, r)
			} else {
				out.WriteRune(r)
			}
		}
	}
	out.WriteByte('"')
}

// encoding/json replaces lone surrogates with U+FFFD; Python fails UTF-8
// encoding instead. Reject them before that lossy replacement can occur.
func validSurrogates(raw []byte) bool {
	for i := 0; i < len(raw); i++ {
		if raw[i] != '\\' {
			continue
		}
		i++
		if i >= len(raw) {
			return false
		}
		if raw[i] != 'u' {
			continue
		}
		if i+4 >= len(raw) {
			return false
		}
		n, err := strconv.ParseUint(string(raw[i+1:i+5]), 16, 16)
		if err != nil {
			return false
		}
		i += 4
		if n >= 0xdc00 && n <= 0xdfff {
			return false
		}
		if n >= 0xd800 && n <= 0xdbff {
			if i+6 >= len(raw) || raw[i+1] != '\\' || raw[i+2] != 'u' {
				return false
			}
			low, err := strconv.ParseUint(string(raw[i+3:i+7]), 16, 16)
			if err != nil || low < 0xdc00 || low > 0xdfff {
				return false
			}
			i += 6
		}
	}
	return true
}
