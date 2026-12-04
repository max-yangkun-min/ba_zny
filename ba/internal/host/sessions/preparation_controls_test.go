package sessions

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func preparationJournal(t *testing.T, raw []byte) (string, string) {
	t.Helper()
	workspace := t.TempDir()
	root := filepath.Join(workspace, "s1", ".blade", "history")
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "session.jsonl")
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	return workspace, path
}

func TestReadPreparationControlsMatchesCommittedJournal(t *testing.T) {
	raw := []byte("{\"kind\":\"run_start\",\"run_id\":\"r0\"}\n\nnot json\n" +
		"{\"kind\":\"truncate\",\"import_boundary\":true,\"log_seq\":10}\n" +
		"{\"kind\":\"message\",\"id\":\"u\",\"message\":{\"role\":\"user\",\"content\":NaN},\"log_seq\":11}\n" +
		"{\"kind\":\"run_start\",\"run_id\":\"r1\",\"pre_llm_rejected\":true,\"log_seq\":12}\n" +
		"{\"kind\":\"step_end\",\"run_id\":\"r1\",\"log_seq\":13}\n" +
		"{\"kind\":\"run_end\",\"run_id\":\"r1\",\"log_seq\":14}")
	workspace, path := preparationJournal(t, raw)
	full, err := ReadRootMetadataAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	controls, seq, err := ReadPreparationControls(t.Context(), workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	if seq != AdmissionLogSeq(full) || len(controls) != 4 || len(EntriesAfterImport(controls)) != 2 ||
		controls[0].LogSeq != 1 || controls[3].LogSeq != 13 || string(controls[2].Extra["run_id"]) != `"r1"` ||
		string(controls[2].Extra["pre_llm_rejected"]) != "true" {
		t.Fatalf("controls=%+v seq=%d, full seq=%d", controls, seq, AdmissionLogSeq(full))
	}
	if err := os.WriteFile(path, []byte("{\"kind\":\"message\",\"log_seq\":0}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := ReadPreparationControls(t.Context(), workspace, "s1"); err == nil {
		t.Fatal("invalid committed sequence accepted")
	}
	if err := os.WriteFile(path, []byte{0xff, '\n'}, 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := ReadPreparationControls(t.Context(), workspace, "s1"); err == nil {
		t.Fatal("invalid committed UTF-8 accepted")
	}
}

func TestAdmissionWriterMatchesRepairedEntriesAndCurrentDigest(t *testing.T) {
	for _, suffix := range []string{`{"kind":"message","id":"second","parent_id":"first"}`, "\xe4\xba", ""} {
		t.Run(fmt.Sprintf("tail-%d", len(suffix)), func(t *testing.T) {
			workspace, path := preparationJournal(t, []byte("\ninvalid syntax\n{\"kind\":\"message\",\"id\":\"first\"}\n\n"+suffix))
			writer, err := OpenAdmissionWriter(workspace, "s1", nil, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer writer.Close()
			entries, err := writer.Entries()
			if err != nil {
				t.Fatal(err)
			}
			reference, err := ReadRootMetadataAt(workspace, "s1")
			if err != nil || !reflect.DeepEqual(entries, reference.Entries) {
				t.Fatalf("cached entries differ after repair: %v", err)
			}
			raw, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			version := fmt.Sprintf("%x", sha256.Sum256(raw))
			if err := writer.ValidatePreparedHistory(workspace, version); err != nil {
				t.Fatal(err)
			}
			if _, err := writer.Append(context.Background(), Entry{Kind: "run_recovered"}); err != nil {
				t.Fatal(err)
			}
			if err := writer.ValidatePreparedHistory(workspace, version); !errors.Is(err, ErrHistoryChanged) {
				t.Fatalf("append left cached digest valid: %v", err)
			}
		})
	}
}
