package runner

import (
	"bytes"
	"context"
	"encoding/json"
	"image"
	"image/png"
	"reflect"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestDrainRunCommandsWrapsWholePreparedSupplement(t *testing.T) {
	textPart := func(text string) map[string]any {
		return map[string]any{"type": "text", "text": text}
	}
	imagePart := func(path string) map[string]any {
		return map[string]any{"type": "image_url", "image_url": map[string]any{
			"url": "/api/sessions/s1/media/" + path, "source_path": path,
		}}
	}
	marker := "Inspect this image\n[附件: photo.png] 已上传到工作区路径: images/photo.png"
	for _, tt := range []struct {
		name      string
		input     any
		wantReads int
	}{
		{"string", "continue", 0},
		{"uploaded_image", marker, 1},
		{"text_parts", []any{textPart("continue")}, 0},
		{"text_and_image", []any{textPart("inspect"), imagePart("photo.png")}, 0},
		{"image_only", []any{imagePart("photo.png")}, 0},
		{"ordered_parts", []any{textPart("first"), imagePart("one.png"), textPart("between"), imagePart("two.png"), textPart("last")}, 0},
		{"empty_parts", []any{}, 0},
	} {
		t.Run(tt.name, func(t *testing.T) {
			ctx := context.Background()
			r, done := redisFixture(t)
			defer done()
			workspace, _ := historyFixture(t)
			if _, err := r.SubmitRun(ctx, RunRequest{SessionID: "s1", RunID: "r1", UserID: "u1", Kind: "start"}); err != nil {
				t.Fatal(err)
			}
			claims, err := r.ClaimNew(ctx, "owner", 1)
			if err != nil || len(claims) != 1 {
				t.Fatalf("claim=%v error=%v", claims, err)
			}
			h, err := r.StartClaim(ctx, workspace, "owner", 1, claims[0], json.RawMessage(`{"model":"test"}`))
			if err != nil || h == nil {
				t.Fatalf("handle=%v error=%v", h, err)
			}
			defer h.Close(ctx)
			var encoded bytes.Buffer
			if err := png.Encode(&encoded, image.NewRGBA(image.Rect(0, 0, 2, 2))); err != nil {
				t.Fatal(err)
			}
			reads := 0
			var input, prepared any
			var inputBefore, preparedBefore []byte
			var backing []any
			h.PrepareInput = func(ctx context.Context, content any) (any, error) {
				input = content
				inputBefore, _ = json.Marshal(content)
				prepared, err = sessions.PrepareInputAttachments(ctx, workspace, "s1", content, func(_ context.Context, path string) ([]byte, error) {
					reads++
					if path != "images/photo.png" {
						t.Fatalf("unexpected attachment path %q", path)
					}
					return encoded.Bytes(), nil
				})
				if parts, ok := prepared.([]any); ok {
					backing = make([]any, len(parts)+2)
					copy(backing, parts)
					backing[len(parts)] = "unused capacity"
					prepared = backing[:len(parts)]
				}
				preparedBefore, _ = json.Marshal(prepared)
				return prepared, err
			}
			payload, err := json.Marshal(map[string]any{"run_id": "r1", "message": tt.input})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := r.SendCommand(ctx, "s1", Command{ID: "append", Kind: "AppendInput", Payload: payload}); err != nil {
				t.Fatal(err)
			}
			entries, stopped, err := h.DrainRunCommands(ctx, "r1", "", false)
			if err != nil || stopped || len(entries) != 1 {
				t.Fatalf("entries=%v stopped=%v error=%v", entries, stopped, err)
			}
			var message struct {
				Content any `json:"content"`
				Display any `json:"_display_content"`
			}
			if err := json.Unmarshal(entries[0].Message, &message); err != nil {
				t.Fatal(err)
			}
			t.Logf("prepared supplement: %s", entries[0].Message)
			if reads != tt.wantReads {
				t.Errorf("attachment reads=%d, want %d", reads, tt.wantReads)
			}
			inputAfter, _ := json.Marshal(input)
			preparedAfter, _ := json.Marshal(prepared)
			display, _ := json.Marshal(message.Display)
			if !bytes.Equal(inputAfter, inputBefore) || !bytes.Equal(preparedAfter, preparedBefore) {
				t.Errorf("input or prepared parts mutated: input=%s prepared=%s", inputAfter, preparedAfter)
			}
			if !bytes.Equal(display, preparedBefore) {
				t.Errorf("display=%s, want unwrapped prepared input %s", display, preparedBefore)
			}
			if backing != nil && (backing[len(backing)-2] != "unused capacity" || backing[len(backing)-1] != nil) {
				t.Errorf("prepared slice backing array mutated: %v", backing)
			}
			if text, ok := message.Display.(string); ok {
				if message.Content != "<user-supplement>"+text+"</user-supplement>" {
					t.Errorf("string content=%v", message.Content)
				}
				return
			}
			parts, ok := message.Content.([]any)
			displayParts := message.Display.([]any)
			if !ok || len(parts) != len(displayParts)+2 {
				t.Fatalf("content=%v, want opening tag, all prepared parts, closing tag", message.Content)
			}
			if !reflect.DeepEqual(parts[0], textPart("<user-supplement>")) ||
				!reflect.DeepEqual(parts[len(parts)-1], textPart("</user-supplement>")) ||
				!reflect.DeepEqual(parts[1:len(parts)-1], displayParts) {
				t.Errorf("content did not enclose all prepared parts in order: %v", message.Content)
			}
			if tt.wantReads > 0 {
				if len(displayParts) != 2 || !reflect.DeepEqual(displayParts[0], textPart(marker)) {
					t.Fatalf("unexpected prepared upload: %v", displayParts)
				}
				imageURL := displayParts[1].(map[string]any)["image_url"].(map[string]any)
				if imageURL["source_path"] != "images/photo.png" || imageURL["width"] != float64(2) || imageURL["height"] != float64(2) {
					t.Errorf("lost prepared image metadata: %v", imageURL)
				}
			}
		})
	}
}

func TestPreparedSupplementProjectsAttachmentsAndDeduplicatesReceipt(t *testing.T) {
	ctx := context.Background()
	r, done := redisFixture(t)
	defer done()
	workspace, _ := historyFixture(t)
	if _, err := r.SubmitRun(ctx, RunRequest{SessionID: "s1", RunID: "r1", UserID: "u1", Kind: "start"}); err != nil {
		t.Fatal(err)
	}
	claims, err := r.ClaimNew(ctx, "owner", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	h, err := r.StartClaim(ctx, workspace, "owner", 1, claims[0], json.RawMessage(`{"model":"test"}`))
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close(ctx)
	cmd := Command{ID: "prepared", Kind: "AppendInput", Payload: json.RawMessage(`{"run_id":"r1","client_request_id":"request","message":"use report","context_attachments":[{"id":"report","label":"报告","content":"完整结果","update_format":"diff"}]}`)}
	if _, err := r.SendCommand(ctx, "s1", cmd); err != nil {
		t.Fatal(err)
	}
	entries, stopped, err := h.DrainRunCommands(ctx, "r1", "", false)
	if err != nil || stopped || len(entries) != 2 || entries[0].Kind != "context" || entries[1].Kind != "message" || entries[1].ParentID != entries[0].ID {
		t.Fatalf("context/user ordering: %+v %v", entries, err)
	}
	if !bytes.Contains(entries[0].Message, []byte("完整结果")) || !bytes.Contains(entries[1].Message, []byte("context_attachments")) {
		t.Fatal("attachments lost")
	}
	var request string
	_ = json.Unmarshal(entries[1].Extra["client_request_id"], &request)
	if request != "request" {
		t.Fatal("request identity lost")
	}
	if _, err := r.SendCommand(ctx, "s1", cmd); err != nil {
		t.Fatal(err)
	}
	if again, _, err := h.DrainRunCommands(ctx, "r1", entries[1].ID, false); err != nil || len(again) != 0 {
		t.Fatalf("duplicate=%+v %v", again, err)
	}
}
