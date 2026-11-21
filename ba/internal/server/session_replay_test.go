package server

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestImportReplayMaterialVerifiesSnapshotsAndBranch(t *testing.T) {
	content := []byte("recorded content")
	digest := fmt.Sprintf("%x", sha256.Sum256(content))
	reference, _ := json.Marshal(map[string]string{"report.txt": digest})
	for _, variant := range []string{"recorded", "bad-digest", "legacy"} {
		t.Run(variant, func(t *testing.T) {
			const base = "source/.blade/history/"
			var buffer bytes.Buffer
			archive := zip.NewWriter(&buffer)
			members := map[string][]byte{
				base + "session.jsonl": []byte(`{"kind":"session_header","id":"source","log_seq":1}
{"kind":"message","id":"first","log_seq":2,"message":{"role":"user","content":"演示"}}
{"kind":"message","id":"last","log_seq":3,"parent_id":"first","message":{"role":"assistant","content":"完成"}}
`),
			}
			if variant != "legacy" {
				members["source/replay_manifest.json"] = []byte(`{"version":1,"source_session_id":"source","branch_tip":"last","children":{"child01":{"name":"/root/report","branch_tip":"child-answer"}}}`)
				members["source/.blade/replay-children/child01.jsonl"] = []byte(`{"kind":"session_header","id":"child01","log_seq":1}
{"kind":"message","id":"child-answer","log_seq":2,"message":{"role":"assistant","content":[{"type":"image_url","image_url":{"url":"/api/sessions/child01/media/` + digest + `"}}]}}
{"kind":"run_end","log_seq":3,"run_id":"child-run"}
`)
				members["source/.blade/replay-children/child01/media/"+digest] = content
				members[base+sessions.ReplaySnapshotName("first", false)] = []byte("{}")
				members[base+sessions.ReplaySnapshotName("first", true)] = reference
				members[base+"replay-files/objects/"+digest] = content
			}
			if variant == "bad-digest" {
				members[base+"replay-files/objects/"+digest] = []byte("tampered")
			}
			for name, raw := range members {
				entry, err := archive.Create(name)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := entry.Write(raw); err != nil {
					t.Fatal(err)
				}
			}
			if err := archive.Close(); err != nil {
				t.Fatal(err)
			}
			reader, err := zip.NewReader(bytes.NewReader(buffer.Bytes()), int64(buffer.Len()))
			if err != nil {
				t.Fatal(err)
			}
			workspace := t.TempDir()
			id, history, err := importReplayMaterial(context.Background(), reader, workspace, 1<<20)
			if variant == "bad-digest" {
				if err == nil {
					t.Fatal("accepted corrupted replay file")
				}
				return
			}
			if err != nil || id != "source" || history.ActiveBranch != "last" {
				t.Fatalf("archive import: id=%q branch=%q error=%v", id, history.ActiveBranch, err)
			}
			if variant == "recorded" {
				child, err := sessions.ReadRootHistoryAt(workspace, "child01")
				if err != nil || child.ActiveBranch != "child-answer" {
					t.Fatalf("missing archived child: %+v %v", child, err)
				}
				image, err := sessions.OpenImageAsset(workspace, "child01", digest, "")
				if err != nil {
					t.Fatalf("missing child media: %v", err)
				}
				image.Close()
				root, err := sessions.OpenReplayFiles(workspace, id)
				if err != nil {
					t.Fatal(err)
				}
				defer root.Close()
				snapshot, err := sessions.LoadReplaySnapshot(root, "first", true)
				if err != nil || snapshot["report.txt"] != digest {
					t.Fatalf("missing file snapshot: %v %v", snapshot, err)
				}
				got, err := sessions.ReplayFileBytes(root, digest)
				if err != nil || !bytes.Equal(got, content) {
					t.Fatalf("file replay mismatch: %q %v", got, err)
				}
			}
		})
	}
}
