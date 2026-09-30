package loop

import (
	"context"
	"encoding/json"

	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

func (e *Engine) publishBackgroundStarted(ctx context.Context, sid, loopName string, args map[string]any, result ToolResult) {
	taskID, _ := result.Metadata["task_id"].(string)
	command, _ := args["command"].(string)
	description, _ := args["description"].(string)
	payload, _ := json.Marshal(map[string]any{
		"loop_name": loopName, "task_id": taskID,
		"command": command, "description": description,
	})
	_ = e.Redis.Publish(ctx, runner.Event{SessionID: sid, Kind: "bg:started", Payload: payload})
}
