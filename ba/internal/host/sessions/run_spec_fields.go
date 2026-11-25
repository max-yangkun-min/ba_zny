package sessions

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
)

// Only recovery needs these fields. All control and business fields stay inline.
// The marker belongs to the entry, not the spec, so unknown spec fields survive.
const runSpecFieldsKey = "run_spec_fields"

// tool_names stays inline for the Python headless submission observer.
var frozenFieldNames = []string{"tools", "system_prompt", "tool_intent_only", "plan_progress_provider", "provider"}
var frozenDigest = regexp.MustCompile(`^[a-f0-9]{64}$`)

type runSpecFields struct {
	Version int               `json:"version"`
	Fields  map[string]string `json:"fields"`
}

func decodeRunSpecFields(entry Entry) (runSpecFields, error) {
	var refs runSpecFields
	if raw := entry.Extra[runSpecFieldsKey]; len(raw) > 0 {
		if err := json.Unmarshal(raw, &refs); err != nil {
			return refs, err
		}
		if refs.Version != 1 || len(refs.Fields) == 0 {
			return refs, errors.New("invalid frozen run fields version")
		}
		for field, digest := range refs.Fields {
			if (field != "tool_specs" && !slices.Contains(frozenFieldNames, field)) || !frozenDigest.MatchString(digest) {
				return refs, errors.New("invalid frozen run field reference")
			}
		}
	}
	return refs, nil
}

func readRunSpecField(root *os.Root, digest string) (json.RawMessage, error) {
	if info, err := root.Lstat("run-spec-fields"); err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return nil, errors.Join(err, ErrPathOutsideRoot)
	}
	name := "run-spec-fields/" + digest + ".json"
	info, err := root.Lstat(name)
	if err != nil {
		return nil, fmt.Errorf("frozen run field %s: %w", digest, err)
	}
	if !info.Mode().IsRegular() {
		return nil, ErrNotRegular
	}
	file, err := root.Open(name)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := readAll(file)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(data)
	if hex.EncodeToString(sum[:]) != digest || !json.Valid(data) {
		return nil, errors.New("frozen run field content does not match its digest")
	}
	return data, nil
}

// ResolveRunSpec expands exactly one frozen snapshot beneath its authorized
// session. Ordinary journal readers deliberately keep references unresolved.
func ResolveRunSpec(workspace, sessionID string, entry Entry) (json.RawMessage, error) {
	root, err := openSessionHistoryRoot(workspace, sessionID)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	return resolveRunSpec(root, entry)
}

func resolveRunSpec(root *os.Root, entry Entry) (json.RawMessage, error) {
	refs, err := decodeRunSpecFields(entry)
	if err != nil {
		return nil, err
	}
	raw := entry.Extra["run_spec"]
	if len(refs.Fields) == 0 {
		return bytes.Clone(raw), nil
	}
	var spec map[string]json.RawMessage
	if err = json.Unmarshal(raw, &spec); err != nil || spec == nil {
		return nil, errors.New("frozen run spec is not an object")
	}
	for field, digest := range refs.Fields {
		if _, exists := spec[field]; exists {
			return nil, errors.New("frozen run field is both inline and referenced")
		}
		value, err := readRunSpecField(root, digest)
		if err != nil {
			return nil, err
		}
		if err := validateFrozenField(field, value); err != nil {
			return nil, err
		}
		spec[field] = value
	}
	return json.Marshal(spec)
}

func validateFrozenField(field string, value json.RawMessage) error {
	value = bytes.TrimSpace(value)
	var kind byte
	switch field {
	case "system_prompt":
		kind = '"'
	case "tools", "tool_specs":
		kind = '['
	default:
		kind = '{'
	}
	if !(len(value) > 0 && value[0] == kind || kind != '"' && bytes.Equal(value, []byte("null"))) {
		return fmt.Errorf("invalid frozen run field type: %s", field)
	}
	return nil
}

// Skip the repeated content check only while the fully verified file retains
// its identity, including ctime to catch same-size rewrites with restored mtime.
var verifiedRunSpecFiles = struct {
	sync.Mutex
	stamps map[string]cacheFileStamp
}{stamps: make(map[string]cacheFileStamp)}

func knownRunSpecFile(root *os.Root, name string, info os.FileInfo) bool {
	stamp, ok := cacheStamp(info)
	if !ok {
		return false
	}
	verifiedRunSpecFiles.Lock()
	defer verifiedRunSpecFiles.Unlock()
	known, exists := verifiedRunSpecFiles.stamps[filepath.Join(root.Name(), name)]
	return exists && known == stamp
}

func rememberRunSpecFile(root *os.Root, name string, info os.FileInfo) {
	stamp, ok := cacheStamp(info)
	if !ok {
		return
	}
	verifiedRunSpecFiles.Lock()
	defer verifiedRunSpecFiles.Unlock()
	if len(verifiedRunSpecFiles.stamps) >= 1024 {
		clear(verifiedRunSpecFiles.stamps)
	}
	verifiedRunSpecFiles.stamps[filepath.Join(root.Name(), name)] = stamp
}

func (w *Writer) freezeRunSpecFields(entry *Entry) error {
	if entry.Kind != "run_start" {
		return nil
	}
	if len(entry.Extra["run_spec"]) == 0 {
		return nil
	}
	if len(entry.Extra[runSpecFieldsKey]) > 0 {
		_, err := resolveRunSpec(w.root, *entry)
		return err
	}
	var spec map[string]json.RawMessage
	if err := json.Unmarshal(entry.Extra["run_spec"], &spec); err != nil || spec == nil {
		return errors.New("run_start requires an object run_spec")
	}
	refs := runSpecFields{Version: 1, Fields: map[string]string{}}
	var wroteFields []string
	for _, field := range frozenFieldNames {
		value, exists := spec[field]
		if !exists {
			continue
		}
		if err := validateFrozenField(field, value); err != nil {
			return err
		}
		// Canonical object keys share content even if producer key order differs.
		// Number spellings and array order survive; no changing per-run bundle.
		decoder := json.NewDecoder(bytes.NewReader(value))
		decoder.UseNumber()
		var content any
		if err := decoder.Decode(&content); err != nil {
			return err
		}
		data, err := json.Marshal(content)
		if err != nil {
			return err
		}
		sum := sha256.Sum256(data)
		digest := hex.EncodeToString(sum[:])
		if err := w.root.Mkdir("run-spec-fields", 0700); err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
		info, err := w.root.Lstat("run-spec-fields")
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return errors.Join(err, ErrPathOutsideRoot)
		}
		name := "run-spec-fields/" + digest + ".json"
		info, err = w.root.Lstat(name)
		if errors.Is(err, os.ErrNotExist) {
			if err = w.writeAsset(name, data); err != nil {
				return err
			}
			wroteFields = append(wroteFields, name)
		} else if err != nil {
			return err
		} else if !knownRunSpecFile(w.root, name, info) {
			if _, err = readRunSpecField(w.root, digest); err != nil {
				return err
			}
			if after, err := w.root.Lstat(name); err == nil {
				beforeStamp, beforeOK := cacheStamp(info)
				afterStamp, afterOK := cacheStamp(after)
				if beforeOK && afterOK && beforeStamp == afterStamp {
					rememberRunSpecFile(w.root, name, after)
				}
			}
		}
		refs.Fields[field] = digest
		delete(spec, field)
	}
	if len(refs.Fields) == 0 {
		return nil
	}
	var err error
	entry.Extra["run_spec"], err = json.Marshal(spec)
	if err == nil {
		entry.Extra[runSpecFieldsKey], err = json.Marshal(refs)
	}
	if err == nil && len(wroteFields) > 0 {
		if !w.deferSync {
			err = syncRootDir(w.root)
		}
		if err == nil {
			for _, name := range wroteFields {
				if info, statErr := w.root.Lstat(name); statErr == nil {
					rememberRunSpecFile(w.root, name, info)
				}
			}
		}
	}
	return err
}

func validateFrozenRunFields(root *os.Root, entries []Entry) error {
	for _, entry := range entries {
		if len(entry.Extra[runSpecFieldsKey]) > 0 {
			if _, err := resolveRunSpec(root, entry); err != nil {
				return err
			}
		}
	}
	return nil
}

// HistoryAssetReferences reads the references from a fixed export log prefix.
func HistoryAssetReferences(raw []byte) ([]string, error) {
	var record struct {
		Kind    string          `json:"kind"`
		Message json.RawMessage `json:"message"`
		Fields  json.RawMessage `json:"run_spec_fields"`
	}
	if err := json.Unmarshal(raw, &record); err != nil {
		normalized := normalizeNonFinite(raw)
		if bytes.Equal(raw, normalized) {
			return nil, err
		}
		if err := json.Unmarshal(normalized, &record); err != nil {
			return nil, err
		}
	}
	refs, err := decodeRunSpecFields(Entry{Extra: map[string]json.RawMessage{runSpecFieldsKey: record.Fields}})
	if err != nil {
		return nil, err
	}
	var result []string
	for _, digest := range refs.Fields {
		result = append(result, "run-spec-fields/"+digest+".json")
	}
	if name, _, _, ok := toolResultReference(record.Kind, record.Message); ok {
		if !validToolResultName(name) {
			return nil, ErrPathOutsideRoot
		}
		result = append(result, toolResultDir+"/"+name)
	}
	return result, nil
}

func ValidateHistoryAsset(historyRoot, relative string) error {
	open := func(name string) (*os.File, error) { return OpenRegularNoFollow(historyRoot, name) }
	if name, ok := strings.CutPrefix(relative, toolResultDir+"/"); ok {
		return validateToolResultFile(open, name)
	}
	digest := strings.TrimSuffix(strings.TrimPrefix(relative, "run-spec-fields/"), ".json")
	if relative != "run-spec-fields/"+digest+".json" || !frozenDigest.MatchString(digest) {
		return ErrPathOutsideRoot
	}
	file, err := open(relative)
	if err != nil {
		return err
	}
	defer file.Close()
	data, err := readAll(file)
	sum := sha256.Sum256(data)
	if err == nil && (hex.EncodeToString(sum[:]) != digest || !json.Valid(data)) {
		err = errors.New("invalid exported frozen run field")
	}
	return err
}

// Import is an explicit writer operation. Rebind image assets inside frozen
// fields just as inline imports did, then publish fresh content references.
func (w *Writer) normalizeImportedRunFields(data []byte, root bool) ([]byte, error) {
	var output bytes.Buffer
	for _, line := range bytes.SplitAfter(data, []byte{'\n'}) {
		if len(bytes.TrimSpace(line)) == 0 || !json.Valid(line) {
			output.Write(line)
			continue
		}
		var entry Entry
		if err := json.Unmarshal(line, &entry); err != nil {
			return nil, err
		}
		_, boundary := entry.Extra[importBoundaryKey]
		delete(entry.Extra, importBoundaryKey)
		header := root && entry.Kind == "session_header"
		if header {
			entry.ID = w.sessionID
		}
		if len(entry.Extra[runSpecFieldsKey]) != 0 {
			spec, err := resolveRunSpec(w.root, entry)
			if err != nil {
				return nil, err
			}
			entry.Extra["run_spec"] = spec
			delete(entry.Extra, runSpecFieldsKey)
			entry, err = w.externalizeImages(entry)
			if err != nil {
				return nil, err
			}
			if err := w.freezeRunSpecFields(&entry); err != nil {
				return nil, err
			}
		} else if !boundary && !header {
			output.Write(line)
			continue
		}
		encoded, err := json.Marshal(entry)
		if err != nil {
			return nil, err
		}
		output.Write(encoded)
		output.WriteByte('\n')
	}
	return output.Bytes(), nil
}
