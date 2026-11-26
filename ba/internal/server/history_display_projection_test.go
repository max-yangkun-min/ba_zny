package server

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestColdDisplayProjectionGolden(t *testing.T) {
	var journal bytes.Buffer
	var seq int
	var tip string
	appendRecord := func(kind, id, fields string) {
		t.Helper()
		seq++
		fmt.Fprintf(&journal, `{"kind":%q,"log_seq":%d`, kind, seq)
		if id != "" {
			fmt.Fprintf(&journal, `,"id":%q`, id)
			if kind != "session_header" {
				fmt.Fprintf(&journal, `,"parent_id":%q`, tip)
				tip = id
			}
		}
		journal.WriteString(fields)
		journal.WriteString("}\n")
	}
	appendRecord("session_header", "s1", "")
	payload := strings.Repeat("large assistant response ", 450)
	longText, _ := json.Marshal(payload)
	appendExchange := func(i int) {
		user, assistant, tool := fmt.Sprintf("u%d", i), fmt.Sprintf("a%d", i), fmt.Sprintf("tool%d", i)
		appendRecord("run_start", "", fmt.Sprintf(`,"timestamp":"2026-11-26T01:00:00Z","run_id":"r%d","run_spec":{"system_prompt":%s}`, i, longText))
		appendRecord("message", user, fmt.Sprintf(`,"message":{"role":"user","content":"request %d"}`, i))
		appendRecord("context", fmt.Sprintf("c%d", i), fmt.Sprintf(`,"source":{"kind":"skill","key":"private"},"data":{"contribution_name":"skill:test","revision":"1","order":1,"action":"published"},"message":{"role":"user","content":%s}`, longText))
		name, toolFile := "Read", "large.txt"
		if i == 2 {
			toolFile = "early.txt"
		}
		if i == 34 || i == 35 {
			name = "AskUserQuestion"
		}
		appendRecord("message", assistant, fmt.Sprintf(`,"input_run_id":"r%d","message":{"role":"assistant","content":%s,"_error":%t,"tool_calls":[{"id":%q,"function":{"name":%q,"arguments":"{}"}}]}`, i, longText, i == 38, tool, name))
		appendRecord("message", fmt.Sprintf("t%d", i), fmt.Sprintf(`,"message":{"role":"tool","tool_call_id":%q,"content":%q,"_evidence":[{"source":"report"}]}`, tool, "__FILE__:"+toolFile))
		appendRecord("step_end", "", "")
		if i == 34 {
			appendRecord("run_end", "", `,"run_id":"r34","status":"waiting_for_input","duration_ms":3200,"pause_tool_data":{"tool_call_id":"tool34","name":"AskUserQuestion","arguments":{"questions":[]}}`)
			appendRecord("run_end", "", `,"run_id":"r34","status":"interrupted","duration_ms":3200`)
		} else if i == 35 {
			appendRecord("run_end", "", `,"run_id":"r35","status":"waiting_for_input","pause_tool_data":{"tool_call_id":"tool35","name":"AskUserQuestion","arguments":{"questions":[]}}`)
			appendRecord("ask_user_answer", "answer35", `,"data":{"tool_call_id":"tool35","answer":"continue"}`)
		} else {
			appendRecord("run_end", "", fmt.Sprintf(`,"run_id":"r%d","status":"completed","duration_ms":7900`, i))
		}
	}
	for i := 1; i <= 40; i++ {
		appendExchange(i)
		if i == 10 {
			parent := tip
			appendRecord("message", "abandoned-user", `,"message":{"role":"user","content":"abandoned"}`)
			appendRecord("message", "abandoned-tool", `,"message":{"role":"tool","content":"__FILE__:abandoned.txt"}`)
			appendRecord("rewind_marker", "", fmt.Sprintf(`,"target_id":%q`, parent))
			tip = parent
		}
		if i == 5 {
			appendRecord("compaction", "", fmt.Sprintf(`,"parent_id":%q,"data":{"compaction_id":"compact-5","status":"streaming"}`, tip))
			appendRecord("compaction", "compact-five", `,"data":{"compaction_id":"compact-5"},"message":{"role":"assistant","content":"early summary"}`)
		}
		if i == 7 {
			appendRecord("run_start", "", fmt.Sprintf(`,"parent_id":%q,"run_id":"economical-7","compaction_run":true,"economical_compaction":true,"run_spec":{"system_prompt":%s}`, tip, longText))
			appendRecord("compaction", "economical-seven", `,"data":{"compaction_id":"economical-7"},"message":{"role":"assistant","content":"maintenance summary"}`)
			appendRecord("run_end", "", `,"run_id":"economical-7","compaction_run":true,"economical_compaction":true,"status":"completed"`)
		}
		if i == 12 {
			// Legacy manual-compaction writes a plain run_start without
			// compaction_run:true followed by a compaction_run:true run_end.
			appendRecord("run_start", "", fmt.Sprintf(`,"run_id":"manual-12","run_spec":{"branch_tip":%q,"system_prompt":%s}`, tip, longText))
			appendRecord("tool_result_archive", "archive-twelve", `,"data":{"compaction_id":"archive-12","summary":"manual archive"}`)
			appendRecord("run_end", "", `,"run_id":"manual-12","compaction_run":true,"status":"completed"`)
		}
		if i == 37 {
			appendRecord("mode_change", "mode", `,"data":{"from":"executing","to":"planning"}`)
			appendRecord("plan_update", "plan", `,"data":{"nodes":[{"id":"p","label":"research","note":"owner only"}]}`)
			appendRecord("compaction", "", fmt.Sprintf(`,"parent_id":%q,"data":{"compaction_id":"compact-37","status":"streaming","started_at":"2026-11-25T00:00:00Z"}`, tip))
			appendRecord("compaction", "summary", `,"data":{"compaction_id":"compact-37"},"message":{"role":"assistant","content":"<compaction-summary>Summary</compaction-summary>"}`)
			appendRecord("tool_result_archive", "archive", `,"data":{"compaction_id":"archive-37","summary":"archived tool result"}`)
			appendRecord("workspace_change", "workspace", `,"data":{"from":"/old","to":"/new"}`)
		}
		if i == 38 {
			appendRecord("ask_user_answer", "answer", `,"data":{"tool_call_id":"tool38","answer":"same text"}`)
			// Context separates the answer from an otherwise duplicate speech.
			appendRecord("context", "answer-context", `,"source":{"kind":"skill","key":"private"},"data":{"contribution_name":"skill:answer","revision":"1","order":1,"action":"retained"}`)
			appendRecord("message", "answer-speech", `,"message":{"role":"user","content":"same text"}`)
			appendRecord("ask_user_answer", "duplicate-answer", `,"data":{"answer":"duplicate"}`)
			appendRecord("message", "duplicate-speech", `,"message":{"role":"user","content":"duplicate"}`)
		}
	}
	appendRecord("mark_deprecated", "", `,"entry_ids":["abandoned-tool","a37"]`)
	// The detached events are deliberately written after newer turns.
	appendRecord("post_chat_followup", "", `,"data":{"assistant_entry_id":"a37","recaption":"delivered","final_artifacts":[{"kind":"link","target":"https://example.com/report","label":"Report"}]}`)
	appendRecord("post_chat_followup", "", `,"data":{"assistant_entry_id":"a39","recaption":"latest summary"}`)
	appendRecord("turn_timing", "", `,"data":{"turn_id":"a36","first_token_delivery_ms":12.5}`)
	appendRecord("turn_error", "", `,"data":{"turn_id":"a38","error_message":"tool failed"}`)
	appendRecord("run_timing", "", `,"data":{"scope":"subagent","run_id":"child-timing","parent_fork_tool_call_id":"tool36","duration_ms":22}`)

	for _, driver := range []string{"sqlite", "pgx"} {
		t.Run(driver, func(t *testing.T) {
			database := displayProjectionDB(t, driver)
			root, path := replayFile(t, journal.String())
			toolDir := filepath.Join(filepath.Dir(path), "tool-results")
			if err := os.Mkdir(toolDir, 0700); err != nil {
				t.Fatal(err)
			}
			for _, name := range []string{"large.txt", "early.txt"} {
				if err := os.WriteFile(filepath.Join(toolDir, name), []byte(payload), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.Symlink(path, filepath.Join(toolDir, "abandoned.txt")); err != nil {
				t.Fatal(err)
			}
			projection := sessions.NewHistoryProjection(database)
			fast, full, gateway := streamTurnsFixture(t, root)
			loader := NewFileHistoryLoader(root)
			loader.Projection = projection
			fast.loader = loader
			full.useStreamTurns(gateway) // Compare the cold full load with the same response encoder.
			ctx := t.Context()
			if _, _, err := projection.ActivePlan(ctx, root, "s1"); err != nil {
				t.Fatal(err)
			}
			var maxPageBytes int64
			for _, owner := range []bool{true, false} {
				turnIndex := func(h *HistoryHandler) *httptest.ResponseRecorder {
					r := httptest.NewRequest(http.MethodGet, "/api/sessions/s1/turn-index", nil)
					user := "viewer"
					if owner {
						user = "owner"
					}
					r = r.WithContext(auth.WithUserIdentityForTest(r.Context(), user, "owner"))
					w := httptest.NewRecorder()
					h.TurnIndex(w, r)
					return w
				}
				got, want := turnIndex(fast), turnIndex(full)
				if got.Code != http.StatusOK || got.Code != want.Code || !bytes.Equal(got.Body.Bytes(), want.Body.Bytes()) {
					t.Fatalf("turn-index differs for owner=%t\nindexed %d %s\nfull %d %s", owner, got.Code, got.Body, want.Code, want.Body)
				}
				for _, visible := range []string{`"entry_id":"answer"`, `"recaption":"delivered"`, `"label":"Report"`} {
					if !strings.Contains(got.Body.String(), visible) {
						t.Fatalf("turn index did not exercise %s", visible)
					}
				}
				if strings.Contains(got.Body.String(), "abandoned") || strings.Contains(got.Body.String(), "duplicate-answer") {
					t.Fatal("turn index included an abandoned or duplicate speech")
				}

				var before *string
				pageCount := 0
				sawStoppedQuestion := false
				for {
					query := "?limit=12&plan_format=graph"
					if before != nil {
						query += "&before=" + url.QueryEscape(*before)
					}
					entries, hit, err := projection.ReadTurnsPageEntries(ctx, root, "s1", before, 12)
					if err != nil || !hit {
						t.Fatalf("%s did not use projection: %t, %v", query, hit, err)
					}
					if entries.JournalBytes <= 0 || entries.JournalBytes >= int64(journal.Len()/3) {
						t.Fatalf("%s read %d of %d journal bytes", query, entries.JournalBytes, journal.Len())
					}
					maxPageBytes = max(maxPageBytes, entries.JournalBytes)
					got, want := readTurnsForTest(fast, query, owner), readTurnsForTest(full, query, owner)
					if got.Code != http.StatusOK || got.Code != want.Code || !bytes.Equal(got.Body.Bytes(), want.Body.Bytes()) {
						t.Fatalf("%s differs for owner=%t (statuses %d and %d; first differing byte %d)", query, owner, got.Code, want.Code, differingByte(got.Body.Bytes(), want.Body.Bytes()))
					}
					var page SessionTurnsPage
					if err := json.Unmarshal(got.Body.Bytes(), &page); err != nil {
						t.Fatal(err)
					}
					for _, turn := range page.Turns {
						if turn.TurnID == "a34" {
							sawStoppedQuestion = true
							if turn.ChatRun == nil || turn.ChatRun.Status != "cancelled" || turn.ChatRun.DurationMS == nil || *turn.ChatRun.DurationMS != 3200 {
								t.Fatalf("paged stopped question: %+v", turn.ChatRun)
							}
						}
					}
					if page.CurrentMode != "planning" || page.LogCursor == nil {
						t.Fatalf("%s lost session metadata: %s, %+v", query, page.CurrentMode, page.LogCursor)
					}
					pageCount++
					if page.NextBefore == nil {
						break
					}
					if pageCount > 20 {
						t.Fatal("pagination did not reach the beginning")
					}
					before = page.NextBefore
				}
				if !sawStoppedQuestion {
					t.Fatal("missing stopped question in paged history")
				}
				if pageCount < 4 {
					t.Fatalf("only exercised %d pages", pageCount)
				}
			}
			index, hit, err := projection.ReadTurnIndexEntries(ctx, root, "s1")
			if err != nil || !hit || index.JournalBytes <= 0 || index.JournalBytes >= int64(journal.Len()/10) {
				t.Fatalf("turn index read %d of %d bytes, hit=%t: %v", index.JournalBytes, journal.Len(), hit, err)
			}
			t.Logf("read %d of %d journal bytes for navigation, at most %d per page", index.JournalBytes, journal.Len(), maxPageBytes)
			checkTurns := func(query string) {
				t.Helper()
				got, want := readTurnsForTest(fast, query, true), readTurnsForTest(full, query, true)
				if got.Code != http.StatusOK || got.Code != want.Code || !bytes.Equal(got.Body.Bytes(), want.Body.Bytes()) {
					t.Fatalf("%s differs after a journal or child change: %d and %d", query, got.Code, want.Code)
				}
			}
			checkTurns("?from_entry_id=a38")
			compactionCursor := "compaction:compact-37"
			if _, hit, err := projection.ReadTurnsPageEntries(ctx, root, "s1", &compactionCursor, 5); err != nil || !hit {
				t.Fatalf("compaction cursor did not use projection: %t, %v", hit, err)
			}
			checkTurns("?limit=5&before=" + compactionCursor)
			file, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0600)
			if err != nil {
				t.Fatal(err)
			}
			_, err = fmt.Fprintf(file, `{"kind":"post_chat_followup","log_seq":%d,"data":{"assistant_entry_id":"a40","recaption":"late append"}}`+"\n", seq+1)
			closeErr := file.Close()
			if err != nil || closeErr != nil {
				t.Fatalf("append followup: %v / %v", err, closeErr)
			}
			checkTurns("?limit=4")
			index, hit, err = projection.ReadTurnIndexEntries(ctx, root, "s1")
			if err != nil || !hit || !strings.Contains(string(index.Annotations[len(index.Annotations)-1].Extra["data"]), "late append") {
				t.Fatalf("late annotation missing after append: %t, %v", hit, err)
			}

			// An unreadable tool result from outside the window proves that the
			// HTTP path itself succeeds without touching the old file.
			earlyTool := filepath.Join(toolDir, "early.txt")
			if err := os.Remove(earlyTool); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(path, earlyTool); err != nil {
				t.Fatal(err)
			}
			if got, want := readTurnsForTest(fast, "?limit=4", true), readTurnsForTest(full, "?limit=4", true); got.Code != http.StatusOK || want.Code != http.StatusBadRequest {
				t.Fatalf("outside-page tool result was accessed by the indexed HTTP path: statuses %d and %d", got.Code, want.Code)
			}
			if err := os.Remove(earlyTool); err != nil {
				t.Fatal(err)
			}
			childDir := filepath.Join(filepath.Dir(path), "subagents")
			if err := os.Mkdir(childDir, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(childDir, "agent-child.jsonl"), nil, 0600); err != nil {
				t.Fatal(err)
			}
			if _, hit, err := projection.ReadTurnsPageEntries(ctx, root, "s1", nil, 4); err != nil || hit {
				t.Fatalf("independent child should take full path: %t, %v", hit, err)
			}
			if _, hit, err := projection.ReadTurnIndexEntries(ctx, root, "s1"); err != nil || hit {
				t.Fatalf("independent child should take full index path: %t, %v", hit, err)
			}
			checkTurns("?limit=4")
			if err := os.Remove(filepath.Join(childDir, "agent-child.jsonl")); err != nil {
				t.Fatal(err)
			}
			const assistantRef = " WHERE session_id='s1' AND ref_kind='turn_page_node' AND ref_key='a40'"
			var length int
			if err := database.QueryRow("SELECT byte_len FROM session_history_query_refs" + assistantRef).Scan(&length); err != nil {
				t.Fatal(err)
			}
			if _, err := database.Exec("UPDATE session_history_query_refs SET byte_len=0" + assistantRef); err != nil {
				t.Fatal(err)
			}
			if _, hit, err := projection.ReadTurnsPageEntries(ctx, root, "s1", nil, 4); err != nil || hit {
				t.Fatalf("corrupt offset should take full path: %t, %v", hit, err)
			}
			checkTurns("?limit=4")
			if _, err := database.Exec("UPDATE session_history_query_refs SET byte_len=$1"+assistantRef, length); err != nil {
				t.Fatal(err)
			}

			file, err = os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0600)
			if err != nil {
				t.Fatal(err)
			}
			_, err = fmt.Fprintf(file, `{"kind":"message","id":"late-tool","parent_id":%q,"log_seq":%d,"message":{"role":"tool","tool_call_id":"tool2","content":"cross-page update"}}`+"\n", tip, seq+2)
			closeErr = file.Close()
			if err != nil || closeErr != nil {
				t.Fatalf("append cross-page result: %v / %v", err, closeErr)
			}
			if _, hit, err := projection.ReadTurnsPageEntries(ctx, root, "s1", nil, 4); err != nil || hit {
				t.Fatalf("cross-page tool attachment should take full path: %t, %v", hit, err)
			}
			checkTurns("?limit=4")
		})
	}
}

func differingByte(a, b []byte) int {
	for i := 0; i < min(len(a), len(b)); i++ {
		if a[i] != b[i] {
			return i
		}
	}
	return min(len(a), len(b))
}

func displayProjectionDB(t *testing.T, driver string) *sql.DB {
	t.Helper()
	var db *sql.DB
	if driver == "sqlite" {
		db = sessionHandlerDB(t)
	} else {
		dsn := os.Getenv("BLADE_TEST_POSTGRES_URL")
		if dsn == "" {
			t.Skip("set BLADE_TEST_POSTGRES_URL for PostgreSQL")
		}
		admin, err := sql.Open(driver, dsn)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { admin.Close() })
		schema := fmt.Sprintf("display_history_%d", time.Now().UnixNano())
		if _, err := admin.Exec("CREATE SCHEMA " + schema); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if _, err := admin.Exec("DROP SCHEMA " + schema + " CASCADE"); err != nil {
				t.Error(err)
			}
		})
		parsed, err := url.Parse(dsn)
		if err != nil {
			t.Fatal(err)
		}
		query := parsed.Query()
		query.Set("search_path", schema)
		parsed.RawQuery = query.Encode()
		db, err = sql.Open(driver, parsed.String())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { db.Close() })
		if _, err := db.Exec("CREATE TABLE sessions (id TEXT PRIMARY KEY)"); err != nil {
			t.Fatal(err)
		}
	}
	insert := "INSERT INTO sessions (id) VALUES ('s1')"
	if driver == "sqlite" {
		insert = "INSERT INTO sessions (id,intent,status,created_at,updated_at,user_id) VALUES ('s1','','created','','','u1')"
	}
	if _, err := db.Exec(insert); err != nil {
		t.Fatal(err)
	}
	migration, err := os.ReadFile("../../../server/alembic/versions/e74c92b1a603_session_history_projection.py")
	if err != nil {
		t.Fatal(err)
	}
	for _, ddl := range strings.Split(string(migration), `"""`) {
		if strings.HasPrefix(strings.TrimSpace(ddl), "CREATE TABLE") {
			if _, err := db.Exec(ddl); err != nil {
				t.Fatal(err)
			}
		}
	}
	return db
}
