package projections

// This file mirrors the metadata extraction boundary used by the Python host.
// Tool output is provider-controlled JSON, so metadata is deliberately parsed
// only from the documented container locations and is removed before the
// remaining result is exposed to the model/history projection.

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"math/big"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

// nonFiniteJSONNumber is used only while handling Python's permissive JSON
// constants. encoding/json intentionally rejects these values, whereas
// Python's json.loads/json.dumps pair accepts and preserves them.
type nonFiniteJSONNumber string

// metaDocument keeps the native map representation expected by the projection
// helpers and, separately, the insertion order of every decoded object. Go's
// map encoder sorts keys; Python's json.dumps keeps insertion order. Tracking
// order here makes the sanitized tool string match both semantics without
// exposing a new ordered-map type in the public API.
type metaDocument struct {
	value   map[string]any
	order   map[uintptr][]string
	markers nonFiniteMarkers
}

type nonFiniteMarkers struct {
	nan, infinity, negativeInfinity string
	surrogatePrefix                 string
}

func makeNonFiniteMarkers(input []byte) nonFiniteMarkers {
	// Include a digest so even a provider-controlled string containing the
	// marker prefix cannot be mistaken for a decoded non-finite token.
	sum := sha256.Sum256(input)
	prefix := fmt.Sprintf("\x00blade-json-%x-", sum[:8])
	return nonFiniteMarkers{
		nan:              prefix + "NaN",
		infinity:         prefix + "Infinity",
		negativeInfinity: prefix + "-Infinity",
		surrogatePrefix:  prefix + "surrogate-",
	}
}

// preservedJSONString is used for JSON strings containing a lone UTF-16
// surrogate escape. Go's encoding/json replaces such escapes with U+FFFD,
// while Python's json.loads retains the code unit and json.dumps emits the
// corresponding \uXXXX escape. The value keeps a collision-resistant private
// marker in place of each lone code unit until it is serialized.
type preservedJSONString struct {
	value  string
	prefix string
}

func (s preservedJSONString) MarshalJSON() ([]byte, error) {
	return encodePreservedJSONString(s.value, s.prefix)
}

func (s preservedJSONString) String() string { return s.value }

// preservedKeyObject gives encoding/json a hook for object keys containing a
// preserved lone-surrogate marker. Values have already been pythonized before
// this wrapper is returned, so their custom JSON encoders remain intact.
type preservedKeyObject map[string]any

func (m preservedKeyObject) MarshalJSON() ([]byte, error) {
	keys := make([]string, 0, len(m))
	for key := range m {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	var out bytes.Buffer
	out.WriteByte('{')
	for i, key := range keys {
		if i > 0 {
			out.WriteByte(',')
		}
		encodedKey, err := encodeJSONString(key)
		if err != nil {
			return nil, err
		}
		out.Write(encodedKey)
		out.WriteByte(':')
		// Values in this wrapper have already passed pythonizeValueSeen. Calling
		// marshalPythonValue again would decode a RawMessage containing \ud800 and
		// turn it back into U+FFFD.
		encodedValue, err := json.Marshal(m[key])
		if err != nil {
			return nil, err
		}
		out.Write(encodedValue)
	}
	out.WriteByte('}')
	return out.Bytes(), nil
}

// MetaCandidate is an internal parsed object together with a callback used
// when the object came from a Bash `output` string. The callback is needed so
// removing metadata from the detached inner object is reflected in its parent.
type metaCandidate struct {
	value     map[string]any
	writeback func()
}

func parseJSONObjectJSON(raw string) (*metaDocument, bool) {
	if !utf8.ValidString(raw) {
		return nil, false
	}
	// Normalize only bare constants outside JSON strings. The marker strings
	// are converted back to a private value immediately after decoding, so they
	// never leak into extracted payloads or sanitized output.
	markers := makeNonFiniteMarkers([]byte(raw))
	normalized := normalizeLoneSurrogateEscapes([]byte(raw), markers)
	normalized = normalizeNonFiniteJSON(normalized, markers)
	dec := json.NewDecoder(bytes.NewReader(normalized))
	dec.UseNumber()
	doc := &metaDocument{
		order:   make(map[uintptr][]string),
		markers: markers,
	}
	value, err := decodeOrderedJSONValue(dec, doc)
	if err != nil {
		return nil, false
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		return nil, false
	}
	object, ok := value.(map[string]any)
	if !ok {
		return nil, false
	}
	doc.value = object
	return doc, true
}

func surrogateMarker(prefix string, code uint16) string {
	return fmt.Sprintf("%s%04x", prefix, code)
}

func isHexDigit(value byte) bool {
	return value >= '0' && value <= '9' || value >= 'a' && value <= 'f' || value >= 'A' && value <= 'F'
}

func parseHexCodeUnit(data []byte, offset int) (uint16, bool) {
	if offset < 0 || offset+4 > len(data) {
		return 0, false
	}
	var code uint16
	for i := 0; i < 4; i++ {
		if !isHexDigit(data[offset+i]) {
			return 0, false
		}
		code <<= 4
		switch c := data[offset+i]; {
		case c >= '0' && c <= '9':
			code |= uint16(c - '0')
		case c >= 'a' && c <= 'f':
			code |= uint16(c-'a') + 10
		default:
			code |= uint16(c-'A') + 10
		}
	}
	return code, true
}

func writeJSONStringMarker(out *bytes.Buffer, marker string) {
	encoded, _ := json.Marshal(marker)
	if len(encoded) >= 2 {
		out.Write(encoded[1 : len(encoded)-1])
	}
}

// normalizeLoneSurrogateEscapes replaces only unpaired UTF-16 escapes inside
// JSON strings with private markers. Paired high/low escapes are left for
// encoding/json, which correctly combines them into a Unicode scalar value.
// Keeping this pass separate from the permissive-number pass makes it clear
// that quoted text is never inspected for NaN/Infinity tokens.
func normalizeLoneSurrogateEscapes(data []byte, markers nonFiniteMarkers) []byte {
	var out bytes.Buffer
	for i := 0; i < len(data); {
		if data[i] != '"' {
			out.WriteByte(data[i])
			i++
			continue
		}
		// Copy the opening quote and process one JSON string at a time.
		out.WriteByte(data[i])
		i++
		for i < len(data) {
			if data[i] == '"' {
				out.WriteByte(data[i])
				i++
				break
			}
			if data[i] != '\\' {
				out.WriteByte(data[i])
				i++
				continue
			}
			if i+1 >= len(data) {
				out.WriteByte(data[i])
				i++
				continue
			}
			if data[i+1] != 'u' || i+6 > len(data) {
				out.Write(data[i : i+2])
				i += 2
				continue
			}
			code, ok := parseHexCodeUnit(data, i+2)
			if !ok || (code < 0xd800 || code > 0xdfff) {
				out.Write(data[i : i+6])
				i += 6
				continue
			}
			if code >= 0xd800 && code <= 0xdbff {
				// A high surrogate is paired only with an immediately adjacent
				// low-surrogate escape. Any other character makes it lone.
				if i+12 <= len(data) && data[i+6] == '\\' && data[i+7] == 'u' {
					low, lowOK := parseHexCodeUnit(data, i+8)
					if lowOK && low >= 0xdc00 && low <= 0xdfff {
						out.Write(data[i : i+12])
						i += 12
						continue
					}
				}
			}
			writeJSONStringMarker(&out, surrogateMarker(markers.surrogatePrefix, code))
			i += 6
		}
	}
	return out.Bytes()
}

func markerCode(value, prefix string, offset int) (uint16, int, bool) {
	if !strings.HasPrefix(value[offset:], prefix) {
		return 0, offset, false
	}
	start := offset + len(prefix)
	code, ok := parseHexCodeUnit([]byte(value), start)
	if !ok || start+4 > len(value) {
		return 0, offset, false
	}
	return code, start + 4, true
}

const surrogateMarkerBase = "\x00blade-json-"

// genericSurrogateMarker recognizes markers from this document or from a
// detached nested output document. The latter has its own digest-derived
// prefix, and object keys cannot carry the preservedJSONString wrapper, so
// key serialization needs a prefix-independent form of the check.
func genericSurrogateMarker(value string, offset int) (uint16, int, bool) {
	if offset < 0 || !strings.HasPrefix(value[offset:], surrogateMarkerBase) {
		return 0, offset, false
	}
	start := offset + len(surrogateMarkerBase)
	const digestLen = 16
	const suffix = "-surrogate-"
	if start+digestLen+len(suffix)+4 > len(value) {
		return 0, offset, false
	}
	for i := 0; i < digestLen; i++ {
		if !isHexDigit(value[start+i]) {
			return 0, offset, false
		}
	}
	suffixStart := start + digestLen
	if value[suffixStart:suffixStart+len(suffix)] != suffix {
		return 0, offset, false
	}
	codeStart := suffixStart + len(suffix)
	code, ok := parseHexCodeUnit([]byte(value), codeStart)
	if !ok || code < 0xd800 || code > 0xdfff {
		return 0, offset, false
	}
	return code, codeStart + 4, true
}

func encodePreservedJSONString(value, prefix string) ([]byte, error) {
	// Encode ordinary segments independently and insert the original escape at
	// each marker.  Replacing the marker's encoded bytes in one large string
	// would also replace an unrelated provider string that happened to contain
	// the same marker text.
	var out bytes.Buffer
	out.WriteByte('"')
	offset := 0
	for offset < len(value) {
		// Find the next *valid* marker. A prefix-shaped substring that does not
		// end in four hex digits is ordinary provider data.
		markerStart := -1
		search := offset
		for search < len(value) {
			relative := strings.Index(value[search:], prefix)
			if relative < 0 {
				break
			}
			candidate := search + relative
			if _, _, ok := markerCode(value, prefix, candidate); ok {
				markerStart = candidate
				break
			}
			search = candidate + len(prefix)
		}
		if markerStart < 0 {
			markerStart = len(value)
		}
		segment := value[offset:markerStart]
		encoded, err := encodeJSONString(segment)
		if err != nil {
			return nil, err
		}
		if len(encoded) < 2 {
			return nil, fmt.Errorf("invalid encoded JSON string")
		}
		out.Write(encoded[1 : len(encoded)-1])
		if markerStart == len(value) {
			break
		}
		code, end, _ := markerCode(value, prefix, markerStart)
		out.WriteString(fmt.Sprintf("\\u%04x", code))
		offset = end
	}
	out.WriteByte('"')
	return out.Bytes(), nil
}

func containsSurrogateMarker(value, prefix string) bool {
	for offset := 0; offset < len(value); {
		index := strings.Index(value[offset:], prefix)
		if index < 0 {
			return false
		}
		index += offset
		if _, _, ok := markerCode(value, prefix, index); ok {
			return true
		}
		offset = index + len(prefix)
	}
	return false
}

func decodeOrderedJSONValue(dec *json.Decoder, doc *metaDocument) (any, error) {
	token, err := dec.Token()
	if err != nil {
		return nil, err
	}
	switch value := token.(type) {
	case json.Delim:
		switch value {
		case '{':
			object := make(map[string]any)
			keys := make([]string, 0)
			seen := make(map[string]struct{})
			for dec.More() {
				keyToken, err := dec.Token()
				if err != nil {
					return nil, err
				}
				key, ok := keyToken.(string)
				if !ok {
					return nil, fmt.Errorf("JSON object key is not a string")
				}
				item, err := decodeOrderedJSONValue(dec, doc)
				if err != nil {
					return nil, err
				}
				// Duplicate keys follow Python's json.loads behavior: the last
				// value wins, but the first insertion position is retained.
				if _, exists := seen[key]; !exists {
					seen[key] = struct{}{}
					keys = append(keys, key)
				}
				object[key] = item
			}
			end, err := dec.Token()
			if err != nil || end != json.Delim('}') {
				if err == nil {
					err = fmt.Errorf("unterminated JSON object")
				}
				return nil, err
			}
			doc.order[reflect.ValueOf(object).Pointer()] = keys
			return object, nil
		case '[':
			items := make([]any, 0)
			for dec.More() {
				item, err := decodeOrderedJSONValue(dec, doc)
				if err != nil {
					return nil, err
				}
				items = append(items, item)
			}
			end, err := dec.Token()
			if err != nil || end != json.Delim(']') {
				if err == nil {
					err = fmt.Errorf("unterminated JSON array")
				}
				return nil, err
			}
			return items, nil
		default:
			return nil, fmt.Errorf("unexpected JSON delimiter %q", value)
		}
	case string:
		switch value {
		case doc.markers.nan:
			return nonFiniteJSONNumber("NaN"), nil
		case doc.markers.infinity:
			return nonFiniteJSONNumber("Infinity"), nil
		case doc.markers.negativeInfinity:
			return nonFiniteJSONNumber("-Infinity"), nil
		default:
			if containsSurrogateMarker(value, doc.markers.surrogatePrefix) {
				return preservedJSONString{value: value, prefix: doc.markers.surrogatePrefix}, nil
			}
			return value, nil
		}
	default:
		return value, nil
	}
}

func collectMetaCandidates(doc *metaDocument) []metaCandidate {
	parsed := doc.value
	base := make([]map[string]any, 0, 3)
	base = append(base, parsed)
	for _, key := range []string{"result", "data"} {
		if nested, ok := parsed[key].(map[string]any); ok {
			base = append(base, nested)
		}
	}

	candidates := make([]metaCandidate, 0, len(base)*2)
	for _, object := range base {
		candidates = append(candidates, metaCandidate{value: object})
		rawOutput, ok := object["output"].(string)
		if !ok {
			continue
		}
		innerDoc, ok := parseJSONObjectJSON(rawOutput)
		if !ok {
			continue
		}
		inner := innerDoc.value
		for pointer, keys := range innerDoc.order {
			doc.order[pointer] = keys
		}
		parent := object
		candidates = append(candidates, metaCandidate{
			value: inner,
			writeback: func() {
				parent["output"] = doc.dump(inner)
			},
		})
	}
	return candidates
}

func (doc *metaDocument) dump(value map[string]any) string {
	var out bytes.Buffer
	if err := writePythonJSON(&out, value, doc.order, make(map[visit]bool)); err != nil {
		return "{}"
	}
	return out.String()
}

func dumpJSONObjectJSON(value map[string]any) string {
	// Kept for callers/tests in this package that do not have a parsed
	// document. Such maps have no source order, so sort keys deterministically.
	doc := &metaDocument{value: value, order: make(map[uintptr][]string)}
	return doc.dump(value)
}

func writePythonJSON(out *bytes.Buffer, value any, order map[uintptr][]string, seen map[visit]bool) error {
	if value == nil {
		out.WriteString("null")
		return nil
	}
	switch x := value.(type) {
	case nonFiniteJSONNumber:
		out.WriteString(string(x))
		return nil
	case preservedJSONString:
		encoded, err := x.MarshalJSON()
		if err != nil {
			return err
		}
		out.Write(encoded)
		return nil
	case string:
		encoded, err := encodeJSONString(x)
		if err != nil {
			return err
		}
		out.Write(encoded)
		return nil
	case bool:
		if x {
			out.WriteString("true")
		} else {
			out.WriteString("false")
		}
		return nil
	case json.Number:
		out.WriteString(formatJSONNumber(x.String()))
		return nil
	case float64:
		out.WriteString(formatPythonFloatOrNonFinite(x))
		return nil
	case float32:
		out.WriteString(formatPythonFloatOrNonFinite(float64(x)))
		return nil
	case int:
		out.WriteString(strconv.Itoa(x))
		return nil
	case int8:
		out.WriteString(strconv.FormatInt(int64(x), 10))
		return nil
	case int16:
		out.WriteString(strconv.FormatInt(int64(x), 10))
		return nil
	case int32:
		out.WriteString(strconv.FormatInt(int64(x), 10))
		return nil
	case int64:
		out.WriteString(strconv.FormatInt(x, 10))
		return nil
	case uint:
		out.WriteString(strconv.FormatUint(uint64(x), 10))
		return nil
	case uint8:
		out.WriteString(strconv.FormatUint(uint64(x), 10))
		return nil
	case uint16:
		out.WriteString(strconv.FormatUint(uint64(x), 10))
		return nil
	case uint32:
		out.WriteString(strconv.FormatUint(uint64(x), 10))
		return nil
	case uint64:
		out.WriteString(strconv.FormatUint(x, 10))
		return nil
	case map[string]any:
		return writePythonJSONObject(out, x, order, seen)
	case []any:
		identity := reflect.ValueOf(x).Pointer()
		visitKey := visit{typ: reflect.TypeOf(x), ptr: identity, len: len(x)}
		if identity != 0 {
			if seen[visitKey] {
				return fmt.Errorf("cyclic JSON array")
			}
			seen[visitKey] = true
			defer delete(seen, visitKey)
		}
		out.WriteByte('[')
		for i, item := range x {
			if i > 0 {
				out.WriteString(", ")
			}
			if err := writePythonJSON(out, item, order, seen); err != nil {
				return err
			}
		}
		out.WriteByte(']')
		return nil
	case json.RawMessage:
		out.Write(bytes.TrimSpace(x))
		return nil
	}
	// Handle aliases and caller-constructed maps/slices without making the
	// common decoded JSON path pay for reflection.
	rv := reflect.ValueOf(value)
	if !rv.IsValid() {
		out.WriteString("null")
		return nil
	}
	for rv.Kind() == reflect.Pointer || rv.Kind() == reflect.Interface {
		if rv.IsNil() {
			out.WriteString("null")
			return nil
		}
		rv = rv.Elem()
	}
	if rv.Kind() == reflect.Map && rv.Type().Key().Kind() == reflect.String {
		converted := make(map[string]any, rv.Len())
		keys := rv.MapKeys()
		for _, key := range keys {
			converted[key.String()] = rv.MapIndex(key).Interface()
		}
		return writePythonJSONObject(out, converted, order, seen)
	}
	if rv.Kind() == reflect.Slice || rv.Kind() == reflect.Array {
		out.WriteByte('[')
		for i := 0; i < rv.Len(); i++ {
			if i > 0 {
				out.WriteString(", ")
			}
			if err := writePythonJSON(out, rv.Index(i).Interface(), order, seen); err != nil {
				return err
			}
		}
		out.WriteByte(']')
		return nil
	}
	// Last-resort compatibility path for values supplied directly by Go
	// callers. pythonizeValue handles the existing projection structs.
	return writePythonJSON(out, pythonizeValue(value), order, seen)
}

func writePythonJSONObject(out *bytes.Buffer, value map[string]any, order map[uintptr][]string, seen map[visit]bool) error {
	if value == nil {
		out.WriteString("null")
		return nil
	}
	identity := reflect.ValueOf(value).Pointer()
	visitKey := visit{typ: reflect.TypeOf(value), ptr: identity, len: len(value)}
	if identity != 0 {
		if seen[visitKey] {
			return fmt.Errorf("cyclic JSON object")
		}
		seen[visitKey] = true
		defer delete(seen, visitKey)
	}
	keyOrder, ok := order[identity]
	if !ok {
		keyOrder = make([]string, 0, len(value))
		for key := range value {
			keyOrder = append(keyOrder, key)
		}
		sort.Strings(keyOrder)
	}
	// A map may have been edited after parsing. Preserve source order for keys
	// that remain, then append newly added keys in deterministic order.
	keys := make([]string, 0, len(value))
	seenKeys := make(map[string]struct{}, len(value))
	for _, key := range keyOrder {
		if _, exists := value[key]; exists {
			keys = append(keys, key)
			seenKeys[key] = struct{}{}
		}
	}
	var added []string
	for key := range value {
		if _, exists := seenKeys[key]; !exists {
			added = append(added, key)
		}
	}
	sort.Strings(added)
	keys = append(keys, added...)
	out.WriteByte('{')
	for i, key := range keys {
		if i > 0 {
			out.WriteString(", ")
		}
		if err := writeJSONStringKey(out, key); err != nil {
			return err
		}
		out.WriteString(": ")
		if err := writePythonJSON(out, value[key], order, seen); err != nil {
			return err
		}
	}
	out.WriteByte('}')
	return nil
}

func writeJSONStringKey(out *bytes.Buffer, key string) error {
	encoded, err := encodeJSONString(key)
	if err != nil {
		return err
	}
	out.Write(encoded)
	return nil
}

func encodeJSONString(value string) ([]byte, error) {
	// Most strings have no private preservation markers. Keep the ordinary
	// encoder on this fast path; it also handles U+2028/U+2029 normalization.
	if !containsGenericSurrogateMarker(value) {
		return encodeJSONStringBase(value)
	}
	return encodeJSONStringWithGenericMarkers(value)
}

func encodeJSONStringBase(value string) ([]byte, error) {
	var encoded bytes.Buffer
	encoder := json.NewEncoder(&encoded)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return nil, err
	}
	// encoding/json keeps escaping U+2028/U+2029 even when HTML escaping is
	// disabled.  Python's json.dumps(..., ensure_ascii=False), which is the
	// wire format this package mirrors, emits those runes literally.  Replace
	// only an actual JSON unicode escape (not the `\\u2028` text represented by
	// two backslashes) so strings containing a literal escape sequence remain
	// unchanged.
	raw := bytes.TrimSuffix(encoded.Bytes(), []byte{'\n'})
	var result bytes.Buffer
	for i := 0; i < len(raw); {
		if i+6 <= len(raw) && raw[i] == '\\' && raw[i+1] == 'u' {
			code := string(raw[i+2 : i+6])
			if (code == "2028" || code == "2029") && isJSONEscapeUnescaped(raw, i) {
				if code == "2028" {
					result.WriteRune('\u2028')
				} else {
					result.WriteRune('\u2029')
				}
				i += 6
				continue
			}
		}
		result.WriteByte(raw[i])
		i++
	}
	return result.Bytes(), nil
}

func containsGenericSurrogateMarker(value string) bool {
	for offset := 0; offset < len(value); {
		index := strings.Index(value[offset:], surrogateMarkerBase)
		if index < 0 {
			return false
		}
		index += offset
		if _, _, ok := genericSurrogateMarker(value, index); ok {
			return true
		}
		offset = index + len(surrogateMarkerBase)
	}
	return false
}

func encodeJSONStringWithGenericMarkers(value string) ([]byte, error) {
	var out bytes.Buffer
	out.WriteByte('"')
	offset := 0
	for offset < len(value) {
		markerStart := -1
		search := offset
		for search < len(value) {
			relative := strings.Index(value[search:], surrogateMarkerBase)
			if relative < 0 {
				break
			}
			candidate := search + relative
			if _, _, ok := genericSurrogateMarker(value, candidate); ok {
				markerStart = candidate
				break
			}
			search = candidate + len(surrogateMarkerBase)
		}
		if markerStart < 0 {
			markerStart = len(value)
		}
		segment, err := encodeJSONStringBase(value[offset:markerStart])
		if err != nil {
			return nil, err
		}
		if len(segment) < 2 {
			return nil, fmt.Errorf("invalid encoded JSON string")
		}
		out.Write(segment[1 : len(segment)-1])
		if markerStart == len(value) {
			break
		}
		code, end, _ := genericSurrogateMarker(value, markerStart)
		out.WriteString(fmt.Sprintf("\\u%04x", code))
		offset = end
	}
	out.WriteByte('"')
	return out.Bytes(), nil
}

func isJSONEscapeUnescaped(raw []byte, slash int) bool {
	backslashes := 0
	for i := slash - 1; i >= 0 && raw[i] == '\\'; i-- {
		backslashes++
	}
	return backslashes%2 == 0
}

func formatJSONNumber(raw string) string {
	if raw == "NaN" || raw == "Infinity" || raw == "-Infinity" {
		return raw
	}
	if strings.ContainsAny(raw, ".eE") {
		f, err := strconv.ParseFloat(raw, 64)
		if err != nil && math.IsInf(f, 0) {
			if strings.HasPrefix(raw, "-") {
				return "-Infinity"
			}
			return "Infinity"
		}
		return formatPythonFloatOrNonFinite(f)
	}
	if integer, ok := new(big.Int).SetString(raw, 10); ok {
		return integer.String()
	}
	return raw
}

func formatPythonFloatOrNonFinite(value float64) string {
	if math.IsNaN(value) {
		return "NaN"
	}
	if math.IsInf(value, 1) {
		return "Infinity"
	}
	if math.IsInf(value, -1) {
		return "-Infinity"
	}
	return formatPythonFloat(value)
}

func normalizeNonFiniteJSON(data []byte, markers nonFiniteMarkers) []byte {
	var out bytes.Buffer
	inString, escaped := false, false
	for i := 0; i < len(data); {
		if inString {
			out.WriteByte(data[i])
			if escaped {
				escaped = false
			} else if data[i] == '\\' {
				escaped = true
			} else if data[i] == '"' {
				inString = false
			}
			i++
			continue
		}
		if data[i] == '"' {
			inString = true
			out.WriteByte(data[i])
			i++
			continue
		}
		matched, marker := "", ""
		for _, token := range []string{"-Infinity", "Infinity", "NaN"} {
			if !bytes.HasPrefix(data[i:], []byte(token)) {
				continue
			}
			beforeOK := i == 0 || bytes.Contains([]byte{'{', '[', ',', ':', ' ', '\t', '\r', '\n'}, []byte{data[i-1]})
			next := i + len(token)
			afterOK := next >= len(data) || bytes.Contains([]byte{',', '}', ']', ' ', '\t', '\r', '\n'}, []byte{data[next]})
			for next < len(data) && (data[next] == ' ' || data[next] == '\t' || data[next] == '\r' || data[next] == '\n') {
				next++
			}
			// A token followed by ':' is an object key, not a value.
			if next < len(data) && data[next] == ':' {
				afterOK = false
			}
			if beforeOK && afterOK {
				matched, marker = token, token
			}
			break
		}
		if matched != "" {
			var markerValue string
			switch marker {
			case "NaN":
				markerValue = markers.nan
			case "Infinity":
				markerValue = markers.infinity
			default:
				markerValue = markers.negativeInfinity
			}
			quoted, _ := json.Marshal(markerValue)
			out.Write(quoted)
			i += len(matched)
			continue
		}
		out.WriteByte(data[i])
		i++
	}
	return out.Bytes()
}

func nonEmptyString(value any) (string, bool) {
	s, ok := trimmedStringValue(value)
	if !ok {
		return "", false
	}
	return s.text, s.text != ""
}

type trimmedString struct {
	value any
	text  string
}

func trimmedStringValue(value any) (trimmedString, bool) {
	switch x := value.(type) {
	case string:
		text := strings.TrimSpace(x)
		return trimmedString{value: text, text: text}, text != ""
	case preservedJSONString:
		text := strings.TrimSpace(x.value)
		if text == "" {
			return trimmedString{}, false
		}
		return trimmedString{
			value: preservedJSONString{value: text, prefix: x.prefix},
			text:  text,
		}, true
	default:
		return trimmedString{}, false
	}
}

// stringOrEmpty mirrors the Python projection code's `str(value or "")`.
// History records are normally decoded from JSON and therefore contain only
// strings, numbers, booleans, arrays, objects, or null.  Keeping this
// conversion at the boundary is important: older records occasionally used a
// numeric id, and a type assertion would silently turn that id into an empty
// string and break owner matching.
func stringOrEmpty(value any) string {
	if !pythonTruthy(value) {
		return ""
	}
	switch x := value.(type) {
	case string:
		return x
	case bool:
		if x {
			return "True"
		}
		return "False"
	case json.Number:
		return pythonNumberString(x.String())
	case float64:
		return pythonFloatString(x)
	case float32:
		return pythonFloatString(float64(x))
	case int:
		return strconv.Itoa(x)
	case int8:
		return strconv.FormatInt(int64(x), 10)
	case int16:
		return strconv.FormatInt(int64(x), 10)
	case int32:
		return strconv.FormatInt(int64(x), 10)
	case int64:
		return strconv.FormatInt(x, 10)
	case uint:
		return strconv.FormatUint(uint64(x), 10)
	case uint8:
		return strconv.FormatUint(uint64(x), 10)
	case uint16:
		return strconv.FormatUint(uint64(x), 10)
	case uint32:
		return strconv.FormatUint(uint64(x), 10)
	case uint64:
		return strconv.FormatUint(x, 10)
	case fmt.Stringer:
		return x.String()
	default:
		// This path is only a compatibility fallback for callers that construct
		// history maps directly in Go.  fmt.Sprint is closer to Python's str than
		// dropping the value, and all JSON-decoded scalar paths above are exact.
		return fmt.Sprint(value)
	}
}

func pythonTruthy(value any) bool {
	if value == nil {
		return false
	}
	if number, ok := value.(json.Number); ok {
		return pythonNumberTruthy(number.String())
	}
	rv := reflect.ValueOf(value)
	for rv.Kind() == reflect.Interface || rv.Kind() == reflect.Pointer {
		if rv.IsNil() {
			return false
		}
		rv = rv.Elem()
	}
	switch rv.Kind() {
	case reflect.Bool:
		return rv.Bool()
	case reflect.String, reflect.Array, reflect.Map, reflect.Slice:
		return rv.Len() > 0
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return rv.Int() != 0
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return rv.Uint() != 0
	case reflect.Float32, reflect.Float64:
		// Python considers NaN and infinities truthy; only zero is false.
		return rv.Float() != 0
	}
	return true
}

func pythonNumberTruthy(raw string) bool {
	if raw == "NaN" || raw == "Infinity" || raw == "+Infinity" || raw == "-Infinity" {
		return true
	}
	f, err := strconv.ParseFloat(raw, 64)
	if err == nil {
		return f != 0
	}
	// An integer outside float64's range is still non-zero in Python.
	return strings.TrimLeft(raw, "-+") != "0"
}

func pythonNumberString(raw string) string {
	if raw == "NaN" {
		return "nan"
	}
	if raw == "Infinity" || raw == "+Infinity" {
		return "inf"
	}
	if raw == "-Infinity" {
		return "-inf"
	}
	if strings.ContainsAny(raw, ".eE") {
		f, err := strconv.ParseFloat(raw, 64)
		if err != nil && !math.IsInf(f, 0) {
			// Underflow is represented by Python as signed zero; preserve that
			// result rather than exposing ParseFloat's range error.
			if f == 0 {
				if strings.HasPrefix(strings.TrimSpace(raw), "-") {
					return "-0.0"
				}
				return "0.0"
			}
			return raw
		}
		return formatPythonFloatOrNonFinite(f)
	}
	if integer, ok := new(big.Int).SetString(raw, 10); ok {
		return integer.String()
	}
	return raw
}

func pythonFloatString(value float64) string {
	if math.IsNaN(value) {
		return "nan"
	}
	if math.IsInf(value, 1) {
		return "inf"
	}
	if math.IsInf(value, -1) {
		return "-inf"
	}
	return formatPythonFloat(value)
}

func cloneMetaObject(value map[string]any) map[string]any {
	if value == nil {
		return nil
	}
	copy := make(map[string]any, len(value))
	for key, item := range value {
		copy[key] = item
	}
	return copy
}

func normalizeBridgeItem(value any) (map[string]any, bool) {
	item, ok := value.(map[string]any)
	if !ok {
		return nil, false
	}
	actionValue, ok := trimmedStringValue(item["action"])
	if !ok {
		return nil, false
	}
	// Python always exposes a payload key, including when the source omitted it.
	return map[string]any{
		"action": actionValue.value,
		// Pydantic's model_dump(mode="json") serializes non-finite floats as
		// null.  The parser keeps Python's permissive constants as a private
		// sentinel so the sanitized tool text can retain them; normalize the
		// detached side-channel payload before it reaches ContentBlock instead.
		"payload": normalizeProjectionMetaValue(item["payload"]),
	}, true
}

// normalizeProjectionMetaValue converts values accepted by Python's JSON
// parser into the representation emitted by the projection wire models.
// In particular, NaN/Infinity are valid inputs to Python json.loads but are
// rendered as JSON null by Pydantic's mode="json" dump.  Tool metadata is
// otherwise JSON-shaped and therefore only needs recursive map/slice handling
// here; callers may still provide native float values in tests or adapters.
func normalizeProjectionMetaValue(value any) any {
	switch x := value.(type) {
	case nonFiniteJSONNumber:
		return nil
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return nil
		}
		return x
	case float32:
		if math.IsNaN(float64(x)) || math.IsInf(float64(x), 0) {
			return nil
		}
		return x
	case map[string]any:
		if x == nil {
			return nil
		}
		out := make(map[string]any, len(x))
		preservesKey := false
		for key, item := range x {
			if containsGenericSurrogateMarker(key) {
				preservesKey = true
			}
			out[key] = normalizeProjectionMetaValue(item)
		}
		if preservesKey {
			return preservedKeyObject(out)
		}
		return out
	case []any:
		if x == nil {
			return nil
		}
		out := make([]any, len(x))
		for i, item := range x {
			out[i] = normalizeProjectionMetaValue(item)
		}
		return out
	default:
		return value
	}
}

// ExtractToolBridgePayload removes `_meta.bridge` from a JSON tool result and
// returns the normalized bridge items. It scans the top-level object, its
// `result`/`data` objects, and JSON nested in a Bash-style `output` field.
//
// Invalid JSON, non-object JSON, invalid UTF-8, or trailing data is returned
// unchanged with a nil item slice. For a valid object without matching
// metadata, the normalized JSON object is returned (matching Python's
// json.dumps behavior at the API boundary).
func ExtractToolBridgePayload(output string) (string, []map[string]any) {
	parsed, ok := parseJSONObjectJSON(output)
	if !ok {
		return output, nil
	}

	var bridges []map[string]any
	for _, candidate := range collectMetaCandidates(parsed) {
		meta, ok := candidate.value["_meta"].(map[string]any)
		if !ok {
			continue
		}
		rawBridge, exists := meta["bridge"]
		if !exists {
			continue
		}

		var items []any
		switch value := rawBridge.(type) {
		case map[string]any:
			items = []any{value}
		case []any:
			items = value
		default:
			// Python skips unsupported bridge shapes and leaves `_meta.bridge`
			// untouched so another consumer can interpret it.
			continue
		}
		for _, item := range items {
			if normalized, ok := normalizeBridgeItem(item); ok {
				bridges = append(bridges, normalized)
			}
		}
		delete(meta, "bridge")
		if len(meta) == 0 {
			delete(candidate.value, "_meta")
		}
		if candidate.writeback != nil {
			candidate.writeback()
		}
	}

	// A valid object is normalized even if no metadata was found. This matters
	// for the persisted tool-result path, where Python rewrites JSON strings.
	return parsed.dump(parsed.value), bridges
}

func positiveInt(value any) (int, bool) {
	// bool is an int subclass in Python; preserve that small but observable
	// compatibility detail (True -> 1, False is rejected as non-positive).
	if b, ok := value.(bool); ok {
		if b {
			return 1, true
		}
		return 0, false
	}
	if number, ok := value.(json.Number); ok {
		return positiveJSONNumber(number.String())
	}
	if f, ok := value.(float64); ok {
		return positiveFloat(f)
	}
	if f, ok := value.(float32); ok {
		return positiveFloat(float64(f))
	}
	maxInt := int64(^uint(0) >> 1)
	switch x := value.(type) {
	case int:
		if x > 0 {
			return x, true
		}
		return 0, false
	case int8:
		if x > 0 {
			return int(x), true
		}
	case int16:
		if x > 0 {
			return int(x), true
		}
	case int32:
		if x > 0 {
			return int(x), true
		}
	case int64:
		if x > 0 && x <= maxInt {
			return int(x), true
		}
	case uint:
		if x > 0 && uint64(x) <= uint64(maxInt) {
			return int(x), true
		}
	case uint8:
		if x > 0 && uint64(x) <= uint64(maxInt) {
			return int(x), true
		}
	case uint16:
		if x > 0 && uint64(x) <= uint64(maxInt) {
			return int(x), true
		}
	case uint32:
		if x > 0 && uint64(x) <= uint64(maxInt) {
			return int(x), true
		}
	case uint64:
		if x > 0 && x <= uint64(maxInt) {
			return int(x), true
		}
	default:
		return positiveNumericAlias(value)
	}
	return 0, false
}

func positiveJSONNumber(raw string) (int, bool) {
	// A JSON integer maps to Python's arbitrary-precision int.  Parse it as a
	// big.Int first instead of through float64, which would round values near
	// the machine-int limit and could otherwise produce an overflowed height.
	if !strings.ContainsAny(raw, ".eE") {
		n, ok := new(big.Int).SetString(raw, 10)
		if !ok || n.Sign() <= 0 || n.BitLen() > strconv.IntSize-1 {
			return 0, false
		}
		return int(n.Int64()), true
	}
	f, err := strconv.ParseFloat(raw, 64)
	return positiveFloatResult(f, err)
}

func positiveFloat(value float64) (int, bool) {
	return positiveFloatResult(value, nil)
}

func positiveFloatResult(value float64, err error) (int, bool) {
	// Python's int(float) truncates toward zero.  It raises for NaN/Infinity;
	// metadata parsing should instead reject those values and use the default.
	if err != nil || math.IsNaN(value) || math.IsInf(value, 0) || value <= 0 {
		return 0, false
	}
	// The first value not representable by a signed int is 2^(bits-1).  Use an
	// exact power-of-two threshold rather than converting MaxInt to float64,
	// which rounds MaxInt up on 64-bit platforms.
	if value >= math.Ldexp(1, strconv.IntSize-1) {
		return 0, false
	}
	result := int(value)
	return result, result > 0
}

func positiveNumericAlias(value any) (int, bool) {
	rv := reflect.ValueOf(value)
	if !rv.IsValid() {
		return 0, false
	}
	switch rv.Kind() {
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		n := rv.Int()
		if n > 0 && n <= int64(^uint(0)>>1) {
			return int(n), true
		}
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		n := rv.Uint()
		if n > 0 && n <= uint64(^uint(0)>>1) {
			return int(n), true
		}
	case reflect.Float32, reflect.Float64:
		return positiveFloat(rv.Float())
	}
	return 0, false
}

// ExtractToolUIPayload removes the first valid `_meta.ui` object and returns
// its normalized UI descriptor. `resourceHTML` takes precedence over
// `resourceUri`/`resourceURI`, target defaults to preview, and height defaults
// to 240 when absent or invalid.
func ExtractToolUIPayload(output string) (string, map[string]any) {
	parsed, ok := parseJSONObjectJSON(output)
	if !ok {
		return output, nil
	}

	candidates := collectMetaCandidates(parsed)
	for _, candidate := range candidates {
		receipt, ok := candidate.value["mcp2cliCall"].(map[string]any)
		if !ok || len(receipt) != 2 {
			continue
		}
		_, validName := trimmedStringValue(receipt["toolName"])
		_, validArguments := receipt["arguments"].(map[string]any)
		if validName && validArguments {
			delete(candidate.value, "mcp2cliCall")
			if candidate.writeback != nil {
				candidate.writeback()
			}
		}
	}
	for _, candidate := range candidates {
		for _, metaKey := range []string{"_meta", "meta"} {
			meta, ok := candidate.value[metaKey].(map[string]any)
			if !ok {
				continue
			}
			rawUI, ok := meta["ui"].(map[string]any)
			if !ok {
				continue
			}
			htmlValue, _ := trimmedStringValue(rawUI["resourceHTML"])
			uriValue, _ := trimmedStringValue(rawUI["resourceUri"])
			html := htmlValue.text
			uri := uriValue.text
			if uri == "" {
				uriValue, _ = trimmedStringValue(rawUI["resourceURI"])
				uri = uriValue.text
			}
			if html == "" && uri == "" {
				// Invalid UI metadata is intentionally retained for the next parser.
				continue
			}

			ui := map[string]any{"target": "preview", "height": 240}
			if target, ok := rawUI["target"].(string); ok && target == "inline" {
				ui["target"] = "inline"
			}
			if height, ok := positiveInt(rawUI["height"]); ok {
				ui["height"] = height
			}
			if title, ok := trimmedStringValue(rawUI["title"]); ok {
				ui["title"] = title.value
			}
			if app, ok := rawUI["mcpApp"].(map[string]any); ok {
				ui["mcpApp"] = app
			}
			if html != "" {
				ui["resourceHTML"] = htmlValue.value
			} else {
				ui["resourceUri"] = uriValue.value
			}

			delete(meta, "ui")
			if len(meta) == 0 {
				delete(candidate.value, metaKey)
			}
			if candidate.writeback != nil {
				candidate.writeback()
			}
			return parsed.dump(parsed.value), ui
		}
	}

	return parsed.dump(parsed.value), nil
}

// SanitizeToolBridgeContent is a convenient name for projection callers that
// only need the model-visible result and do not consume the side-channel list.
func SanitizeToolBridgeContent(content string) string {
	sanitized, _ := ExtractToolBridgePayload(content)
	return sanitized
}

// SanitizeToolUIContent is the analogous UI-only helper.
func SanitizeToolUIContent(content string) string {
	sanitized, _ := ExtractToolUIPayload(content)
	return sanitized
}
