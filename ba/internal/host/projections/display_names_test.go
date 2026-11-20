package projections

import "testing"

func TestDefaultToolDisplayNameMatchesBuiltinAndRuntimeSpellings(t *testing.T) {
	tests := map[string]string{
		"Bash":                    "执行命令",
		"code_mode_run":           "执行程序",
		"code:run":                "执行程序",
		"code__run":               "执行程序",
		"bash:Bash":               "执行命令",
		"builtin:AskUserQuestion": "向用户提问",
		"file_ops:Read":           "读取文件",
		"file_ops__Read":          "读取文件",
		"bash__Bash":              "执行命令",
		"workflow:run":            "运行固定流程",
		"headless:submit_result":  "提交结果",
		"workflow__run":           "运行固定流程",
		"file_ops__CustomTool":    "file_ops__CustomTool",
		"provider:CustomTool":     "CustomTool",
		"provider__CustomTool":    "provider__CustomTool",
		"CustomTool":              "CustomTool",
	}
	for input, want := range tests {
		if got := DefaultToolDisplayName(input); got != want {
			t.Errorf("%q => %q, want %q", input, got, want)
		}
	}
}

func TestHistoryPreservesDisplayNamesPerToolCall(t *testing.T) {
	entries := []map[string]any{
		{
			"id":   "assistant-old",
			"kind": "message",
			"message": map[string]any{
				"role": "assistant",
				"_blocks": []any{map[string]any{
					"type": "tool_call", "id": "call-old", "name": "dynamic:run", "arguments": "{}",
				}},
				"tool_calls": []any{map[string]any{
					"id": "call-old", "display_name": "旧标签",
					"function": map[string]any{"name": "dynamic:run", "arguments": "{}"},
				}},
			},
		},
		{
			"id":   "assistant-new",
			"kind": "message",
			"message": map[string]any{
				"role": "assistant",
				"_blocks": []any{map[string]any{
					"type": "tool_call", "id": "call-new", "name": "dynamic:run", "arguments": "{}",
				}},
				"tool_calls": []any{map[string]any{
					"id": "call-new", "display_name": "新标签",
					"function": map[string]any{"name": "dynamic:run", "arguments": "{}"},
				}},
			},
		},
	}

	turns, err := NewBuilder(BuilderOptions{
		DisplayNameResolver: func(name string) string { return "默认:" + name },
	}).ProjectHistory(HistoryInput{Entries: entries})
	if err != nil {
		t.Fatalf("history rebuild: %v", err)
	}
	if len(turns) != 2 {
		t.Fatalf("turn count=%d, want 2", len(turns))
	}
	for i, want := range []string{"旧标签", "新标签"} {
		if got := turns[i].ToolCalls[0].DisplayName; got != want {
			t.Fatalf("turn %d tool call label=%q, want %q", i, got, want)
		}
		if got := turns[i].Blocks[0].DisplayName; got == nil || *got != want {
			if got == nil {
				t.Fatalf("turn %d block label is nil, want %q", i, want)
			}
			t.Fatalf("turn %d block label=%q, want %q", i, *got, want)
		}
	}
}

func TestChildPauseKeepsModelDisplayName(t *testing.T) {
	entries := []map[string]any{
		{
			"id":        "child-assistant",
			"kind":      "message",
			"loop_name": "agent:child",
			"message": map[string]any{
				"role": "assistant",
				"tool_calls": []any{map[string]any{
					"id":           "pause-call",
					"display_name": "模型标签",
					"function":     map[string]any{"name": "dynamic:run", "arguments": "{}"},
				}},
			},
		},
		{
			"id":        "child-pause",
			"kind":      "child_pause",
			"loop_name": "root",
			"data": map[string]any{
				"child_loop_name":          "agent:child",
				"child_pause_tool_call_id": "pause-call",
				"parent_fork_tool_call_id": "",
				"pause_tool_data": map[string]any{
					"name":         "dynamic:run",
					"display_name": "暂停标签",
					"tool_call_id": "pause-call",
					"arguments":    map[string]any{"value": 1},
				},
			},
		},
	}

	turns, err := NewBuilder(BuilderOptions{
		DisplayNameResolver: func(name string) string { return "默认:" + name },
	}).ProjectHistory(HistoryInput{Entries: entries})
	if err != nil {
		t.Fatalf("history rebuild: %v", err)
	}
	if len(turns) != 1 {
		t.Fatalf("turn count=%d, want 1", len(turns))
	}
	if got := turns[0].ToolCalls[0].DisplayName; got != "模型标签" {
		t.Fatalf("tool call label=%q, want model label", got)
	}
	if got := turns[0].Blocks[0].DisplayName; got == nil || *got != "模型标签" {
		if got == nil {
			t.Fatalf("tool block label is nil, want model label")
		}
		t.Fatalf("tool block label=%q, want model label", *got)
	}
}
