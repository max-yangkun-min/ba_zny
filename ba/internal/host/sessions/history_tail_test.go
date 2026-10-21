package sessions

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestLiveRootReadsOnlyRecoverableUTF8Tail(t *testing.T) {
	prefix := []byte("{\"kind\":\"message\",\"id\":\"saved\",\"log_seq\":1,\"message\":{\"role\":\"user\",\"content\":\"已保存\"}}\n")
	broken := append([]byte(`{"kind":"message","message":{"content":"`), 0xe4, 0xb8)
	for _, scenario := range []string{"partial_tail", "committed_corruption", "corrupt_prefix"} {
		t.Run(scenario, func(t *testing.T) {
			root := writerTestRoot(t)
			data := append(bytes.Clone(prefix), broken...)
			if scenario != "partial_tail" {
				data = append(data, '\n')
			}
			if scenario == "corrupt_prefix" {
				data = append(data, []byte(`{"kind":"message"`)...)
			}
			path := filepath.Join(root, "session.jsonl")
			if err := os.WriteFile(path, data, 0600); err != nil {
				t.Fatal(err)
			}
			if _, err := ReadFrom(bytes.NewReader(data)); err == nil {
				t.Fatal("strict parser accepted invalid UTF-8")
			}
			workspace := filepath.Dir(filepath.Dir(filepath.Dir(root)))
			history, err := ReadRootHistoryAt(workspace, "s1")
			incremental, _, _, _, streamErr := readRootEntriesAfterAt(workspace, "s1", 0, 0, "", false)
			if scenario != "partial_tail" {
				if err == nil || streamErr == nil {
					t.Fatal("full or incremental reader hid committed corruption")
				}
				return
			}
			if err != nil || len(history.Entries) != 1 || history.Entries[0].ID != "saved" {
				t.Fatalf("durable prefix: %v %v", history.Entries, err)
			}
			if streamErr != nil || len(incremental) != 1 || incremental[0].ID != history.Entries[0].ID {
				t.Fatalf("incremental history differs: %v %v", incremental, streamErr)
			}
			untouched, err := os.ReadFile(path)
			if err != nil || !bytes.Equal(untouched, data) {
				t.Fatalf("reader changed history: %v", err)
			}
			writer, err := openTestWriter(root, nil)
			if err != nil {
				t.Fatal(err)
			}
			if err := writer.Close(); err != nil {
				t.Fatal(err)
			}
			repaired, err := os.ReadFile(path)
			if err != nil || !bytes.Equal(repaired, prefix) {
				t.Fatalf("writer damaged saved prefix: %s %v", repaired, err)
			}
		})
	}
}
