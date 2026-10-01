package server

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

// Admission is asynchronous: a successful Redis enqueue is not a writer CAS.
func TestManualAcceptedThenAdmissionRejectedIsReplayable(t *testing.T) {
	for _, manual := range []bool{true, false} {
		t.Run(map[bool]string{true: "manual", false: "ordinary"}[manual], func(t *testing.T) {
			c, writes := finalizationFixture(t)
			ctx := context.Background()
			if err := writes.Queue.Init(ctx); err != nil {
				t.Fatal(err)
			}
			expected := uint64(0)
			input := &runner.ChatInput{}
			if manual {
				input.StartReason = "manual-compaction"
			}
			if _, err := writes.Queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "accepted", Kind: "start", Input: input, ExpectedAdmissionLogSeq: &expected}); err != nil {
				t.Fatal(err)
			}
			// Another public operation changes the history after enqueue, before claim.
			w, err := writes.Open(ctx, "s1")
			if err != nil {
				t.Fatal(err)
			}
			if _, err = w.Append(ctx, sessions.Entry{Kind: "message", ID: "other-client", Message: json.RawMessage(`{"role":"user","content":"next"}`)}); err != nil {
				t.Fatal(err)
			}
			if err = w.Close(); err != nil {
				t.Fatal(err)
			}
			claims, err := writes.Queue.ClaimNew(ctx, "runner", 1)
			if err != nil || len(claims) != 1 {
				t.Fatalf("claims=%v err=%v", claims, err)
			}
			prepared := 0
			for range 2 {
				h, err := writes.Queue.StartClaim(ctx, c.Workspace, "runner", 1, claims[0], json.RawMessage(`{"start_reason":"manual-compaction"}`), func(context.Context, []sessions.Entry) error { prepared++; return nil })
				if err != nil || h != nil {
					t.Fatalf("handle=%v err=%v", h, err)
				}
			}
			history, err := sessions.ReadRootMetadataAt(c.Workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			receipts := 0
			for _, e := range history.Entries {
				if e.Kind == "run_start" || e.Kind == "run_end" {
					t.Fatalf("invented business record: %+v", e)
				}
				if e.Kind == "run_rejected" {
					receipts++
				}
			}
			if receipts != 1 || prepared != 0 {
				t.Fatalf("receipts=%d prepare/model calls=%d", receipts, prepared)
			}
			for _, statusOnly := range []bool{false, true} {
				for _, after := range []uint64{0, 1} {
					reader := RunnerLogReader{Workspace: c.Workspace, SessionID: "s1", StatusOnly: statusOnly}
					records, err := reader.Read(ctx, after)
					if err != nil {
						t.Fatal(err)
					}
					terminals := 0
					for _, record := range records {
						for _, event := range record["events"].([]map[string]any) {
							if event["type"] != "log:notification" {
								continue
							}
							notification := event["payload"].(map[string]any)["event"].(map[string]any)
							if notification["type"] != "compaction:error" {
								continue
							}
							payload := notification["payload"].(map[string]any)
							if payload["run_id"] != "accepted" || payload["reason"] != "busy" {
								t.Fatalf("notification=%v", notification)
							}
							terminals++
						}
					}
					want := 0
					if manual {
						want = 1
					}
					if terminals != want {
						t.Fatalf("statusOnly=%v after=%d terminals=%d want=%d", statusOnly, after, terminals, want)
					}
					if replay, err := reader.Read(ctx, history.Entries[len(history.Entries)-1].LogSeq); err != nil || len(replay) != 0 {
						t.Fatalf("caught-up replay=%v err=%v", replay, err)
					}
				}
			}
		})
	}
}

func TestManualTerminalRunAssociationAndFallback(t *testing.T) {
	for _, status := range []string{"completed", "failed", "interrupted"} {
		for _, recordKind := range []string{"compaction", "tool_result_archive", "none"} {
			if recordKind == "tool_result_archive" && status != "completed" {
				continue
			}
			withRecord := recordKind != "none"
			for _, manual := range []bool{true, false} {
				name := status + "/" + recordKind + map[bool]string{true: "/manual", false: "/ordinary"}[manual]
				t.Run(name, func(t *testing.T) {
					reason := "ordinary"
					if manual {
						reason = "manual-compaction"
					}
					data := `{"kind":"run_start","log_seq":1,"run_id":"ticket","run_spec":{"start_reason":"` + reason + `"}}` + "\n"
					if withRecord {
						message := ""
						if status == "completed" && recordKind == "compaction" {
							message = `,"message":{"role":"assistant","content":"summary"}`
						}
						data += `{"kind":"` + recordKind + `","id":"summary","log_seq":2,"data":{"compaction_id":"internal-summary-id","trigger":"manual","status":"` + status + `"}` + message + "}\n"
					}
					data += `{"kind":"run_end","log_seq":3,"run_id":"ticket","status":"` + status + `","compaction_run":true,"finish_reason":"runner_lost"}` + "\n"
					root, _ := replayFile(t, data)
					want := "compaction:end"
					if status == "failed" {
						want = "compaction:error"
					}
					if status == "interrupted" {
						want = "compaction:abort"
					}
					for _, statusOnly := range []bool{false, true} {
						for _, after := range []uint64{0, 1, 2} {
							reader := RunnerLogReader{Workspace: root, SessionID: "s1", StatusOnly: statusOnly}
							records, err := reader.Read(context.Background(), after)
							if err != nil {
								t.Fatal(err)
							}
							matched := 0
							for _, record := range records {
								for _, event := range record["events"].([]map[string]any) {
									if event["type"] != "log:notification" {
										continue
									}
									inner := event["payload"].(map[string]any)["event"].(map[string]any)
									payload := inner["payload"].(map[string]any)
									if payload["run_id"] != "ticket" {
										continue
									}
									matched++
									if inner["type"] != want {
										t.Fatalf("terminal=%v", inner)
									}
									if withRecord && payload["compaction_id"] != "internal-summary-id" {
										t.Fatalf("conflated identities: %v", payload)
									}
								}
							}
							expected := 0
							if manual && (!withRecord || after < 2) {
								expected = 1
							}
							if matched != expected {
								t.Fatalf("statusOnly=%v after=%d matched=%d want=%d records=%v", statusOnly, after, matched, expected, records)
							}
						}
					}
				})
			}
		}
	}
}

func TestManualRecoveryKeepsAdmissionBoundary(t *testing.T) {
	for _, manual := range []bool{true, false} {
		for _, stage := range []string{"prepare-failed", "admitted-failed", "reclaimed"} {
			t.Run(map[bool]string{true: "manual/", false: "ordinary/"}[manual]+stage, func(t *testing.T) {
				c, writes := finalizationFixture(t)
				ctx := context.Background()
				if err := writes.Queue.Init(ctx); err != nil {
					t.Fatal(err)
				}
				input := &runner.ChatInput{}
				spec := json.RawMessage(`{"message":"ordinary"}`)
				if manual {
					input.StartReason = "manual-compaction"
					spec = json.RawMessage(`{"start_reason":"manual-compaction"}`)
				}
				if _, err := writes.Queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "ticket", Kind: "start", Input: input}); err != nil {
					t.Fatal(err)
				}
				claims, err := writes.Queue.ClaimNew(ctx, "runner", 1)
				if err != nil || len(claims) != 1 {
					t.Fatalf("claims=%v err=%v", claims, err)
				}
				claim := claims[0]
				if stage != "prepare-failed" {
					h, err := writes.Queue.StartClaim(ctx, c.Workspace, "runner", 1, claim, spec)
					if err != nil || h == nil {
						t.Fatalf("handle=%v err=%v", h, err)
					}
					// Simulate process loss after its actual run_start, without a run_end.
					if err = h.Close(ctx); err != nil {
						t.Fatal(err)
					}
					claim.Request.Input = nil // Recovery must use the admitted durable source.
				}
				for range 2 {
					if stage == "reclaimed" {
						claim.Reclaimed = true
						h, err := writes.Queue.StartClaim(ctx, c.Workspace, "runner", 1, claim, json.RawMessage(`{}`))
						if err != nil || h != nil {
							t.Fatalf("recovery=%v err=%v", h, err)
						}
					} else if err := writes.Queue.FailClaim(ctx, c.Workspace, claim, "invalid_request"); err != nil {
						t.Fatal(err)
					}
				}
				history, err := sessions.ReadRootMetadataAt(c.Workspace, "s1")
				if err != nil {
					t.Fatal(err)
				}
				starts, ends, rejected, business := 0, 0, 0, 0
				for _, e := range history.Entries {
					switch e.Kind {
					case "run_start":
						starts++
					case "run_end":
						ends++
					case "run_rejected":
						rejected++
					}
					if sessions.BusinessRunStatus(e) != "" {
						business++
					}
				}
				if manual && stage == "prepare-failed" {
					if starts != 0 || ends != 0 || rejected != 1 {
						t.Fatalf("start/end/rejected=%d/%d/%d", starts, ends, rejected)
					}
				} else if starts != 1 || ends != 1 || rejected != 0 {
					t.Fatalf("start/end/rejected=%d/%d/%d", starts, ends, rejected)
				}
				if manual && business != 0 {
					t.Fatalf("manual polluted business: %d", business)
				}
				if !manual && business != 2 {
					t.Fatalf("ordinary business controls=%d", business)
				}
				for _, statusOnly := range []bool{false, true} {
					reader := RunnerLogReader{Workspace: c.Workspace, SessionID: "s1", StatusOnly: statusOnly}
					records, err := reader.Read(ctx, 0)
					if err != nil {
						t.Fatal(err)
					}
					terminal := 0
					for _, record := range records {
						for _, event := range record["events"].([]map[string]any) {
							if event["type"] != "log:notification" {
								continue
							}
							inner := event["payload"].(map[string]any)["event"].(map[string]any)
							payload := inner["payload"].(map[string]any)
							if payload["run_id"] == "ticket" {
								terminal++
								want := "compaction:error"
								if stage == "reclaimed" {
									want = "compaction:abort"
								}
								if inner["type"] != want {
									t.Fatal(inner)
								}
							}
						}
					}
					want := 0
					if manual {
						want = 1
					}
					if terminal != want {
						t.Fatalf("statusOnly=%v terminal=%d want=%d", statusOnly, terminal, want)
					}
				}
			})
		}
	}
}
