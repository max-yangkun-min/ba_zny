package server

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

func TestGoQueueDeliveryKeepsReceiptIdentityAndCompensatesUnknownResult(t *testing.T) {
	for _, name := range []string{"accepted", "rejected", "uncertain", "disconnect"} {
		t.Run(name, func(t *testing.T) {
			c, _ := finalizationFixture(t)
			createChatQueueTables(t, c.DB)
			store := chatqueue.Store{DB: c.DB}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			snapshot, err := store.Enqueue(ctx, "s1", "more information", nil, nil)
			if err != nil {
				t.Fatal(err)
			}
			item := snapshot.Items[0]
			q := queueBusiness{store: store, workspace: t.TempDir(), control: func(context.Context, string) (runnerControlState, error) {
				return runnerControlState{RunID: "r1", Source: "runner", Status: "running"}, nil
			}, reconcile: func(context.Context, string) error { return nil }}
			q.command = func(sendCtx context.Context, sid string, cmd runner.Command) error {
				var payload map[string]string
				if err := json.Unmarshal(cmd.Payload, &payload); err != nil {
					t.Fatal(err)
				}
				if sid != "s1" || cmd.ID != item.ID || cmd.Kind != "AppendInput" || payload["run_id"] != "r1" || payload["message"] != item.Content {
					t.Fatalf("wrong command: %+v", cmd)
				}
				switch name {
				case "rejected":
					return runner.ErrQueueFull
				case "uncertain":
					return errors.New("reply lost")
				case "disconnect":
					cancel()
					if sendCtx.Err() != nil {
						t.Fatal("socket cancellation canceled delivery")
					}
				}
				return nil
			}
			_, err = q.deliver(ctx, "s1", item.ID, item.Version)
			if (err != nil) != (name == "rejected" || name == "uncertain") {
				t.Fatalf("result: %v", err)
			}
			current, err := store.Item(context.Background(), "s1", item.ID)
			if err != nil {
				t.Fatal(err)
			}
			want := chatqueue.Delivering
			if name == "rejected" {
				want = chatqueue.Pending
			}
			if current.Status != want || (current.Error != nil) != (name == "rejected" || name == "uncertain") {
				t.Fatalf("wrong compensation: %+v", current)
			}
		})
	}
}

func TestGoQueueDeliverySettlesTerminalReceiptBeforeReleasingInput(t *testing.T) {
	for _, received := range []bool{false, true} {
		name := "unreceived"
		if received {
			name = "received"
		}
		t.Run(name, func(t *testing.T) {
			c, writes := finalizationFixture(t)
			c = WithRunnerQueueSettlement(c)
			createChatQueueTables(t, c.DB)
			store := chatqueue.Store{DB: c.DB}
			ctx := context.Background()
			snapshot, err := store.Enqueue(ctx, "s1", "late information", nil, nil)
			if err != nil {
				t.Fatal(err)
			}
			item := snapshot.Items[0]
			ended := false
			q := queueBusiness{store: store, workspace: t.TempDir(), reconcile: c.Consume, control: func(context.Context, string) (runnerControlState, error) {
				status := "running"
				if ended {
					status = "completed"
				}
				return runnerControlState{RunID: "r1", Status: status, Source: "runner"}, nil
			}}
			q.command = func(context.Context, string, runner.Command) error {
				writer, err := writes.Open(ctx, "s1")
				if err != nil {
					return err
				}
				defer writer.Close()
				start, _ := sessions.RunStartEntry("r1", json.RawMessage(`{"mode":"executing"}`))
				if _, err = writer.Append(ctx, start); err != nil {
					return err
				}
				if received {
					_, err = writer.Append(ctx, sessions.Entry{ID: "msg", Kind: "message", Message: json.RawMessage(`{"role":"user","content":"late information"}`), Extra: map[string]json.RawMessage{"run_id": json.RawMessage(`"r1"`), "command_id": json.RawMessage(`"` + item.ID + `"`)}})
					if err != nil {
						return err
					}
				}
				end, _ := sessions.RunEndEntry("r1", sessions.RunOutcome{Status: "completed"})
				_, err = writer.Append(ctx, end)
				ended = true
				return err
			}
			snapshot, err = q.deliver(ctx, "s1", item.ID, item.Version)
			if err != nil {
				t.Fatal(err)
			}
			current, err := store.Item(ctx, "s1", item.ID)
			if err != nil {
				t.Fatal(err)
			}
			want := chatqueue.Pending
			if received {
				want = chatqueue.Consumed
			}
			if current.Status != want {
				t.Fatalf("receipt lost: %+v snapshot=%+v", current, snapshot)
			}
		})
	}
}

func TestUnsupportedImmediateInputStaysPendingEditableAndCancellable(t *testing.T) {
	for _, options := range []string{`{"refs":[{"id":"selected"}]}`, `{"topic_asset_refs":[{"topic_id":"topic","path":"a.txt"}]}`, `{"output_schema":{"type":"object"}}`} {
		t.Run(options, func(t *testing.T) {
			d, _ := dispatchFixture(t)
			ctx := context.Background()
			snapshot, err := d.business.store.EnqueueInput(ctx, "s1", "original-request", json.RawMessage(`"original"`), json.RawMessage(options), nil, "")
			if err != nil {
				t.Fatal(err)
			}
			item := snapshot.Items[0]
			d.business.control = func(context.Context, string) (runnerControlState, error) {
				return runnerControlState{RunID: "active-run", Source: "runner", Status: "running"}, nil
			}
			d.business.command = func(context.Context, string, runner.Command) error { t.Fatal("unsupported input was sent"); return nil }
			if _, err = d.business.deliver(ctx, "s1", item.ID, item.Version); err == nil {
				t.Fatal("unsupported immediate input accepted")
			}
			pending, err := d.business.store.Item(ctx, "s1", item.ID)
			if err != nil || pending.Status != chatqueue.Pending || pending.Version != item.Version || pending.RunID != nil {
				t.Fatalf("refusal changed persistent item: %+v %v", pending, err)
			}
			if _, err = d.business.store.Update(ctx, "s1", item.ID, "edited", pending.Version); err != nil {
				t.Fatal(err)
			}
			edited, err := d.business.store.Item(ctx, "s1", item.ID)
			if err != nil || edited.Content != "edited" {
				t.Fatalf("edit: %+v %v", edited, err)
			}
			if _, err = d.business.store.Cancel(ctx, "s1", item.ID, &edited.Version); err != nil {
				t.Fatal(err)
			}
			cancelled, err := d.business.store.Prepared(ctx, "s1", "original-request")
			if err != nil || cancelled.QueueStatus != "cancelled" {
				t.Fatalf("cancel: %+v %v", cancelled, err)
			}
		})
	}
}
