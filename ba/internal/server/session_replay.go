package server

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func registerRunnerReplay(mux *http.ServeMux, database *sql.DB, postgres bool, reader *sessions.Reader, workspace string,
	emit func(context.Context, string, string, any) error,
) {
	writeError := func(w http.ResponseWriter, err error) {
		switch {
		case errors.Is(err, sql.ErrNoRows):
			writeJSONError(w, http.StatusNotFound, "找不到会话")
		case errors.Is(err, sessions.ErrReplayInactive):
			writeJSONError(w, http.StatusConflict, "会话已退出回放")
		default:
			writeJSONError(w, http.StatusServiceUnavailable, "暂时无法访问回放会话")
		}
	}
	mux.HandleFunc("POST /api/internal/runner/replay-state", func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			serverapi.Lookup
			Update map[string]any `json:"update"`
		}
		if !decodeRunnerRequest(w, r, &request) {
			return
		}
		for name := range request.Update {
			switch name {
			case "status", "ended_at", "next_source_entry_id", "next_input_hint", "tool_failure", "tool_action":
			default:
				writeJSONError(w, http.StatusUnprocessableEntity, "不支持的回放设置")
				return
			}
		}
		ctx := r.Context()
		var raw json.RawMessage
		var err error
		if len(request.Update) == 0 {
			raw, err = sessions.ReadReplayState(ctx, database, postgres, request.SessionID, request.UserID)
		} else {
			raw, err = sessions.MergeActiveReplayState(ctx, database, postgres, request.SessionID, request.UserID, request.Update)
		}
		if err != nil {
			writeError(w, err)
			return
		}
		response := map[string]any{"session_id": request.SessionID, "replay_state": raw}
		if len(request.Update) > 0 && emit != nil {
			_ = emit(ctx, "session:updated", request.SessionID, response)
		}
		writeSessionJSON(w, http.StatusOK, response)
	})
	mux.HandleFunc("POST /api/internal/runner/replay-children", func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			serverapi.Lookup
			SourceID string `json:"source_id"`
			Create   bool   `json:"create"`
		}
		if !decodeRunnerRequest(w, r, &request) {
			return
		}
		ctx := r.Context()
		raw, err := sessions.ReadReplayState(ctx, database, postgres, request.SessionID, request.UserID)
		if err != nil {
			writeError(w, err)
			return
		}
		var state sessions.ReplayState
		if json.Unmarshal(raw, &state) != nil || state.Status != "replay" || validSessionID(state.SourceSessionID) == "" ||
			validSessionID(request.SessionID) == "" {
			writeError(w, sessions.ErrReplayInactive)
			return
		}
		names := make(map[string]string)
		if state.Imported {
			material, err := sessions.ReadReplayChildMaterial(workspace, request.SessionID, state)
			if err != nil {
				writeError(w, err)
				return
			}
			for id, child := range material {
				names[id] = child.Name
			}
		} else {
			children, err := reader.Subagents(ctx, state.SourceSessionID, request.UserID)
			if err != nil {
				writeError(w, err)
				return
			}
			for _, child := range children {
				if child.SubagentName != nil {
					names[child.ID] = *child.SubagentName
				}
			}
		}
		name := names[request.SourceID]
		if request.SourceID == "" || name == "" {
			writeSessionJSON(w, http.StatusOK, map[string]any{"names": names})
			return
		}
		id := sessions.ReplayChildID(request.SessionID, request.SourceID)
		found, err := reader.Get(ctx, id)
		ownsTarget := func(child *sessions.Session) bool {
			return child != nil && sessions.IsReplayChild(*child) && child.ParentSessionID != nil &&
				*child.ParentSessionID == request.SessionID && sessions.IsSessionOwner(child.UserID, request.UserID)
		}
		if err == nil && found == nil && request.Create {
			err = createRunnerReplayChild(ctx, database, postgres, workspace, id, request.SessionID, request.UserID, request.SourceID, name)
			if err == nil {
				found, err = reader.Get(ctx, id)
			}
		}
		if err != nil {
			writeError(w, err)
			return
		}
		if !ownsTarget(found) {
			id = ""
		}
		writeSessionJSON(w, http.StatusOK, map[string]any{"target_id": id})
	})
}

func createRunnerReplayChild(ctx context.Context, db *sql.DB, postgres bool, workspace, id, parent, user, source, name string) error {
	root := filepath.Join(workspace, id)
	if err := os.Mkdir(root, 0700); err != nil && !errors.Is(err, fs.ErrExist) {
		return err
	}
	if err := os.MkdirAll(filepath.Join(root, "workspace"), 0700); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Join(root, ".blade", "history"), 0700); err != nil {
		return err
	}
	writer, err := sessions.OpenWriter(workspace, id, nil)
	if err != nil {
		return err
	}
	defer writer.Close()
	history, err := writer.History()
	if err != nil {
		return err
	}
	if len(history.Entries) == 0 {
		if _, err := writer.Append(ctx, sessions.Entry{Kind: "session_header", ID: id, Intent: name}); err != nil {
			return err
		}
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	values := []any{id, name, now, now, user, parent, name, "replay:" + source, containerWorkspacePath(id)}
	binds := make([]string, len(values))
	for index := range binds {
		binds[index] = sqlBind(postgres, index+1)
	}
	_, err = db.ExecContext(ctx, `INSERT INTO sessions(id,intent,created_at,updated_at,user_id,parent_session_id,subagent_name,subagent_create_request_id,workspace_path,subagent_readonly,is_persistent,status)
		VALUES (`+strings.Join(binds, ",")+`,TRUE,TRUE,'created') ON CONFLICT(id) DO NOTHING`, values...)
	return err
}

func (h *SessionHandler) importReplayHandler(database *sql.DB, postgres bool) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, status, detail, headers := h.authenticate(r)
		if status != 0 {
			auth.CopyErrorHeaders(w, headers, false)
			writeProblem(w, status, detail)
			return
		}
		const maxArchive = 512 << 20
		r.Body = http.MaxBytesReader(w, r.Body, maxArchive)
		if err := r.ParseMultipartForm(4 << 20); err != nil {
			writeProblem(w, 422, "无法读取回放文件")
			return
		}
		defer r.MultipartForm.RemoveAll()
		upload, info, err := r.FormFile("file")
		if err != nil {
			writeProblem(w, 422, "请选择回放文件")
			return
		}
		defer upload.Close()
		archive, err := zip.NewReader(upload, info.Size)
		if err != nil {
			writeProblem(w, 422, "回放文件不是有效的 ZIP")
			return
		}
		mode := r.FormValue("mode")
		if mode != "sandbox_files_only" && mode != "live_tools" {
			writeProblem(w, 422, "请选择回放方式")
			return
		}
		id := "replay-" + strings.ToLower(rand.Text())
		tmp := filepath.Join(h.workspace, id)
		if err := os.Mkdir(tmp, 0700); err != nil {
			writeReaderError(w, r, id, err)
			return
		}
		created := false
		defer func() {
			if !created {
				_ = os.RemoveAll(tmp)
			}
		}()
		ctx := r.Context()
		sourceWorkspace := sessions.ReplaySourceWorkspace(h.workspace, id, sessions.ReplayState{Imported: true})
		source, history, err := importReplayMaterial(ctx, archive, sourceWorkspace, maxArchive)
		if err != nil {
			writeProblem(w, 422, "ZIP 中的回放素材不完整或无效")
			return
		}
		first, ok := history.ReplaySlice("")
		if !ok {
			writeProblem(w, 422, "ZIP 中没有可回放的对话")
			return
		}
		title := strings.TrimSpace(r.FormValue("name"))
		if title == "" {
			title = "导入的演示"
		}
		if len([]rune(title)) > 256 {
			writeProblem(w, 422, "演示名称太长")
			return
		}
		if err := createReplayHistory(ctx, h.workspace, id, sessions.Session{Intent: title}, ""); err != nil {
			writeReaderError(w, r, id, err)
			return
		}
		technical := r.FormValue("preset") == "technical"
		state := map[string]any{"imported": true, "source_session_id": source, "source_branch_tip": history.ActiveBranch,
			"status": "replay", "next_source_entry_id": first.ID, "mode": mode, "speed": 5,
			"on_mismatch": "silent", "hide_failed_tools": !technical, "show_input_hint": true,
			"show_next_button": technical, "next_input_hint": first.InputHint()}
		if technical {
			state["on_mismatch"] = "ask"
		}
		encoded, _ := json.Marshal(state)
		now := time.Now().UTC().Format(time.RFC3339Nano)
		values := []any{id, title, now, now, user, containerWorkspacePath(id), string(encoded)}
		binds := make([]string, len(values))
		for index := range values {
			binds[index] = sqlBind(postgres, index+1)
		}
		_, err = database.ExecContext(ctx, "INSERT INTO sessions(id,intent,created_at,updated_at,user_id,workspace_path,replay_state,is_persistent) VALUES ("+strings.Join(binds, ",")+",true)", values...)
		if err != nil {
			writeReaderError(w, r, id, err)
			return
		}
		created = true
		writeSessionJSON(w, http.StatusOK, map[string]any{"session_id": id})
	})
}

func importReplayMaterial(ctx context.Context, archive *zip.Reader, workspace string, sizeLimit uint64) (string, sessions.History, error) {
	var empty sessions.History
	invalid := errors.New("invalid replay archive")
	files := make(map[string]*zip.File)
	prefix, found := "", false
	const journal = ".blade/history/session.jsonl"
	var total uint64
	for _, file := range archive.File {
		name := strings.TrimSuffix(file.Name, "/")
		if !fs.ValidPath(name) || name == "." || strings.ContainsAny(name, "\\\x00") || len(files) >= 20000 {
			return "", empty, invalid
		}
		if file.FileInfo().IsDir() {
			continue
		}
		if !file.Mode().IsRegular() || files[name] != nil || file.UncompressedSize64 > sizeLimit-total {
			return "", empty, invalid
		}
		total += file.UncompressedSize64
		files[name] = file
		if name == journal || strings.HasSuffix(name, "/"+journal) {
			if found {
				return "", empty, invalid
			}
			prefix, found = strings.TrimSuffix(name, journal), true
		}
	}
	if !found {
		return "", empty, invalid
	}
	source := strings.TrimSuffix(prefix, "/")
	if source == "" {
		source = "replay-archive"
	}
	if validSessionID(source) == "" {
		return "", empty, invalid
	}
	read := func(file *zip.File, limit int64) ([]byte, error) {
		if file == nil || file.UncompressedSize64 > uint64(limit) {
			return nil, invalid
		}
		stream, err := file.Open()
		if err != nil {
			return nil, err
		}
		defer stream.Close()
		data, err := io.ReadAll(io.LimitReader(stream, limit+1))
		if int64(len(data)) > limit {
			return nil, invalid
		}
		return data, err
	}
	var manifest struct {
		Version   int                                     `json:"version"`
		Source    string                                  `json:"source_session_id"`
		BranchTip string                                  `json:"branch_tip"`
		Children  map[string]sessions.ReplayChildMaterial `json:"children"`
	}
	if file := files[prefix+"replay_manifest.json"]; file != nil {
		data, err := read(file, 64<<10)
		if err != nil || json.Unmarshal(data, &manifest) != nil || manifest.Version != 1 || manifest.Source != source {
			return "", empty, invalid
		}
	}
	rawHistory, err := read(files[prefix+journal], 32<<20)
	if err != nil {
		return "", empty, err
	}
	root := filepath.Join(workspace, source)
	for _, folder := range []string{"workspace", ".blade/history"} {
		if err := os.MkdirAll(filepath.Join(root, folder), 0700); err != nil {
			return "", empty, err
		}
	}
	writer, err := sessions.OpenWriter(workspace, source, nil)
	if err != nil {
		return "", empty, err
	}
	defer writer.Close()
	children := make(map[string][]byte)
	historyPrefix := prefix + ".blade/history/"
	for name, file := range files {
		relative, belongs := strings.CutPrefix(name, historyPrefix)
		if !belongs {
			continue
		}
		if strings.HasPrefix(relative, "subagents/") {
			data, err := read(file, 32<<20)
			if err != nil {
				return "", empty, err
			}
			children[strings.TrimPrefix(relative, "subagents/")] = data
		}
		if strings.HasPrefix(relative, "tool-results/") || strings.HasPrefix(relative, "media/") || strings.HasPrefix(relative, "run-spec-fields/") {
			data, err := read(file, 32<<20)
			if err != nil {
				return "", empty, err
			}
			if err := writer.ImportAsset(relative, bytes.NewReader(data)); err != nil {
				return "", empty, err
			}
		}
	}
	if _, err := writer.ImportHistory(ctx, rawHistory, children); err != nil {
		return "", empty, err
	}
	history, err := writer.History()
	if err != nil {
		return "", empty, err
	}
	if manifest.Version != 0 && history.ActiveBranch != manifest.BranchTip {
		return "", empty, invalid
	}
	if len(manifest.Children) != 0 {
		names := make(map[string]bool)
		for childID, child := range manifest.Children {
			name, valid := strings.CutPrefix(child.Name, "/root/")
			if !valid || name == "" || strings.ContainsAny(name, "/\\\x00") || names[child.Name] ||
				validSessionID(childID) == "" || childID == source {
				return "", empty, invalid
			}
			names[child.Name] = true
			data, err := read(files[prefix+".blade/replay-children/"+childID+".jsonl"], 32<<20)
			if err != nil {
				return "", empty, err
			}
			entries, err := sessions.ReadFrom(bytes.NewReader(data))
			if err != nil || len(entries) == 0 || sessions.HistoryFromEntries(entries).ActiveBranch != child.BranchTip {
				return "", empty, invalid
			}
			dir := filepath.Join(workspace, childID, ".blade", "history")
			if err := os.MkdirAll(dir, 0700); err != nil {
				return "", empty, err
			}
			if err := os.MkdirAll(filepath.Join(workspace, childID, "workspace"), 0700); err != nil {
				return "", empty, err
			}
			if err := os.WriteFile(filepath.Join(dir, "session.jsonl"), data, 0600); err != nil {
				return "", empty, err
			}
			importedMedia := make(map[string]bool)
			for _, entry := range entries {
				for _, asset := range sessions.ReplayMessageImageIDs(childID, entry.Message) {
					file := files[prefix+".blade/replay-children/"+childID+"/media/"+asset]
					if file == nil || importedMedia[asset] {
						continue
					}
					image, err := read(file, 32<<20)
					if err != nil {
						return "", empty, err
					}
					if digest, err := sessions.StoreImageAsset(workspace, childID, image); err != nil || digest != asset {
						return "", empty, invalid
					}
					importedMedia[asset] = true
				}
			}
		}
		data, err := json.Marshal(manifest.Children)
		if err != nil {
			return "", empty, err
		}
		if err := os.WriteFile(filepath.Join(root, ".blade", sessions.ReplayChildrenFile), data, 0600); err != nil {
			return "", empty, err
		}
	}
	if manifest.Version != 0 {
		recording, err := sessions.OpenReplayFiles(workspace, source)
		if err != nil {
			return "", empty, err
		}
		defer recording.Close()
		objects := make(map[string]bool)
		for _, entry := range history.ActiveBranchEntries() {
			for _, after := range []bool{false, true} {
				file := files[historyPrefix+sessions.ReplaySnapshotName(entry.ID, after)]
				if file == nil {
					continue
				}
				data, err := read(file, 2<<20)
				var snapshot map[string]string
				if err != nil || json.Unmarshal(data, &snapshot) != nil || snapshot == nil {
					return "", empty, invalid
				}
				for name, digest := range snapshot {
					if !sessions.ValidReplayFilePath(name) {
						return "", empty, invalid
					}
					if objects[digest] {
						continue
					}
					contents, err := read(files[historyPrefix+"replay-files/objects/"+digest], sessions.ReplayFileMaxBytes)
					if err != nil {
						return "", empty, err
					}
					actual, err := sessions.StoreReplayFile(recording, contents)
					if err != nil || actual != digest {
						return "", empty, invalid
					}
					objects[digest] = true
				}
				if err := sessions.StoreReplaySnapshot(recording, entry.ID, after, snapshot); err != nil {
					return "", empty, err
				}
			}
		}
	}
	return source, history, nil
}

func (h *SessionHandler) replayHandler(database *sql.DB, postgres bool, resolver *sessionVersionPathResolver) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, status, detail, headers := h.authenticate(r)
		if status != 0 {
			auth.CopyErrorHeaders(w, headers, false)
			writeProblem(w, status, detail)
			return
		}
		ctx, id := r.Context(), validSessionID(r.PathValue("session_id"))
		session, err := h.reader.Get(ctx, id)
		if err != nil {
			writeReaderError(w, r, id, err)
			return
		}
		if session == nil || session.UserID == nil || *session.UserID != user {
			writeProblem(w, http.StatusNotFound, "Session not found")
			return
		}
		var body struct {
			Mode            string `json:"mode"`
			Preset          string `json:"preset"`
			Status          string `json:"status"`
			Speed           *int   `json:"speed"`
			HideFailedTools *bool  `json:"hide_failed_tools"`
			OnMismatch      string `json:"on_mismatch"`
			ShowInputHint   *bool  `json:"show_input_hint"`
			ShowNextButton  *bool  `json:"show_next_button"`
			RecordWorkspace *bool  `json:"record_workspace_snapshots"`
			ToolAction      *struct {
				ID     string `json:"id"`
				Choice string `json:"choice"`
			} `json:"tool_action"`
		}
		if r.Method != http.MethodGet {
			if json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&body) != nil ||
				(body.Speed != nil && *body.Speed != 1 && *body.Speed != 2 && *body.Speed != 5) ||
				(body.OnMismatch != "" && body.OnMismatch != "silent" && body.OnMismatch != "ask") ||
				(body.Status != "" && body.Status != "autonomous") {
				writeProblem(w, http.StatusUnprocessableEntity, "回放设置无效")
				return
			}
		}
		fields := make(map[string]any)
		if body.Speed != nil {
			fields["speed"] = *body.Speed
		}
		if body.OnMismatch != "" {
			fields["on_mismatch"] = body.OnMismatch
		}
		for key, flag := range map[string]*bool{
			"hide_failed_tools": body.HideFailedTools, "show_input_hint": body.ShowInputHint, "show_next_button": body.ShowNextButton,
		} {
			if flag != nil {
				fields[key] = *flag
			}
		}
		if r.Method == http.MethodPatch {
			if body.ToolAction != nil {
				var current struct {
					Status  string `json:"status"`
					Failure *struct {
						ID string `json:"id"`
					} `json:"tool_failure"`
					Action json.RawMessage `json:"tool_action"`
				}
				action := body.ToolAction
				if len(fields) != 0 || body.Status != "" || body.RecordWorkspace != nil || action.ID == "" ||
					(action.Choice != "retry" && action.Choice != "skip" && action.Choice != "stop") {
					writeProblem(w, http.StatusUnprocessableEntity, "回放工具操作无效")
					return
				}
				if json.Unmarshal(session.ReplayState, &current) != nil || current.Status != "replay" ||
					current.Failure == nil || current.Failure.ID != action.ID || (len(current.Action) > 0 && string(current.Action) != "null") {
					writeProblem(w, http.StatusConflict, "该工具已不再等待操作")
					return
				}
				fields["tool_action"] = action
			}
			if body.RecordWorkspace != nil {
				fields["record_workspace_snapshots"] = *body.RecordWorkspace
			}
			if len(session.ReplayState) == 0 && (body.RecordWorkspace == nil || len(fields) != 1 || body.Status != "") {
				writeProblem(w, http.StatusNotFound, "此对话未开启回放")
				return
			}
			if body.Status == "autonomous" {
				guard, err := sessions.TryHistoryGuard(h.workspace, id)
				if err != nil {
					writeProblem(w, http.StatusConflict, "请先停止当前回放")
					return
				}
				defer guard.Close()
				fields["status"], fields["ended_at"] = body.Status, time.Now().UTC()
				fields["tool_failure"], fields["tool_action"] = nil, nil
			}
			state, err := sessions.MergeReplayState(ctx, database, postgres, id, user, fields)
			if err != nil {
				writeReaderError(w, r, id, err)
				return
			}
			writeSessionJSON(w, http.StatusOK, map[string]any{"replay_state": state})
			return
		}

		guard, guardErr := sessions.TryHistoryGuard(h.workspace, id)
		if guardErr == nil {
			defer guard.Close()
		}
		history, err := sessions.ReadRootHistoryAt(h.workspace, id)
		first, found := history.ReplaySlice("")
		metadataRoot := filepath.Join(h.workspace, id, ".blade")
		skillRoot, skillErr := resolveSessionSkillSnapshot(ctx, h.workspace, id, *session, resolver)
		reason := ""
		switch {
		case errors.Is(guardErr, sessions.ErrHistoryBusy) || session.Status == "running" || session.Status == "streaming":
			reason = "对话还在进行中，等这一轮结束再回放"
		case guardErr != nil || err != nil || !found:
			reason = "没有可回放的录制对话"
		case sessionHasSolutionIdentity(*session) && (skillErr != nil || validateExportSolutionSnapshot(
			ExportSource{Metadata: metadataRoot, SkillSnapshot: skillRoot, RequireSkillSnapshot: true}, *session) != nil):
			reason = "会话的运行快照不完整"
		}
		if r.Method == http.MethodGet {
			var explanation any
			if reason != "" {
				explanation = reason
			}
			writeSessionJSON(w, http.StatusOK, map[string]any{"session_id": id, "intent": session.Intent, "supported": reason == "", "reason": explanation})
			return
		}
		if reason != "" {
			writeProblem(w, http.StatusUnprocessableEntity, reason)
			return
		}
		if body.Mode == "" {
			body.Mode = "sandbox_files_only"
		}
		if body.Mode != "sandbox_files_only" && body.Mode != "live_tools" {
			writeProblem(w, http.StatusUnprocessableEntity, "请选择有效的回放模式")
			return
		}
		technical := body.Preset == "technical"
		state := map[string]any{"source_session_id": id, "status": "replay", "next_source_entry_id": first.ID,
			"source_branch_tip": history.ActiveBranch,
			"mode":              body.Mode, "speed": 5, "hide_failed_tools": !technical, "on_mismatch": "silent",
			"show_input_hint": true, "show_next_button": technical, "next_input_hint": first.InputHint()}
		if technical {
			state["on_mismatch"] = "ask"
		}
		for key, value := range fields {
			if key != "status" {
				state[key] = value
			}
		}
		stateJSON, _ := json.Marshal(state)
		targetID := "replay-" + strings.ToLower(rand.Text())
		targetRoot := filepath.Join(h.workspace, targetID)
		if err := os.Mkdir(targetRoot, 0700); err != nil {
			writeReaderError(w, r, targetID, err)
			return
		}
		var targetSkills string
		created := false
		defer func() {
			if !created {
				_ = os.RemoveAll(targetRoot)
				if targetSkills != "" {
					_ = os.RemoveAll(targetSkills)
				}
			}
		}()
		if err := createReplayHistory(ctx, h.workspace, targetID, *session, metadataRoot); err != nil {
			writeReaderError(w, r, targetID, err)
			return
		}
		if skillErr == nil && snapshotPathExists(skillRoot) {
			targetSkills, err = resolveSessionSkillSnapshot(ctx, h.workspace, targetID, *session, resolver)
			if err == nil {
				err = copyReplayDirectory(skillRoot, targetSkills)
			}
			if err != nil {
				writeReaderError(w, r, targetID, err)
				return
			}
		}
		now := time.Now().UTC().Format(time.RFC3339Nano)
		bind := func(index int) string { return sqlBind(postgres, index) }
		query := `INSERT INTO sessions(id,intent,status,created_at,updated_at,user_id,solution_id,solution_identity_json,biz_role_id,model,is_persistent,workspace_path,replay_state,disable_tools_json,plugin_selection)
			SELECT ` + bind(1) + `,intent,'created',` + bind(2) + `,` + bind(3) + `,user_id,solution_id,solution_identity_json,biz_role_id,model,true,` + bind(4) + `,` + bind(5) + `,disable_tools_json,plugin_selection
			FROM sessions WHERE id=` + bind(6) + ` AND user_id=` + bind(7)
		result, err := database.ExecContext(ctx, query, targetID, now, now, containerWorkspacePath(targetID), string(stateJSON), id, user)
		if err == nil {
			var count int64
			count, err = result.RowsAffected()
			if err == nil && count != 1 {
				err = sql.ErrNoRows
			}
		}
		if err != nil {
			writeReaderError(w, r, targetID, err)
			return
		}
		created = true
		writeSessionJSON(w, http.StatusOK, map[string]any{"session_id": targetID})
	})
}

func createReplayHistory(ctx context.Context, workspace, targetID string, source sessions.Session, metadataRoot string) error {
	target := filepath.Join(workspace, targetID, ".blade")
	if err := os.Mkdir(filepath.Join(workspace, targetID, "workspace"), 0700); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Join(target, "history"), 0700); err != nil {
		return err
	}
	if snapshot := filepath.Join(metadataRoot, "session-solution"); metadataRoot != "" && snapshotPathExists(snapshot) {
		if err := copyReplayDirectory(snapshot, filepath.Join(target, "session-solution")); err != nil {
			return err
		}
	}
	if metadataRoot != "" {
		setup, err := readSnapshotFile(metadataRoot, "session-setup.json", "session setup")
		if err == nil {
			if err := os.WriteFile(filepath.Join(target, "session-setup.json"), setup, 0600); err != nil {
				return err
			}
		} else if !errors.Is(err, fs.ErrNotExist) && sessionHasSolutionIdentity(source) {
			return err
		}
	}
	writer, err := sessions.OpenWriter(workspace, targetID, nil)
	if err != nil {
		return err
	}
	intent, _ := json.Marshal(source.Intent)
	_, err = writer.Append(ctx, sessions.Entry{Kind: "session_header", ID: targetID,
		Timestamp: time.Now().UTC().Format(time.RFC3339Nano), Extra: map[string]json.RawMessage{"intent": intent}})
	return errors.Join(err, writer.Close())
}

func copyReplayDirectory(source, destination string) error {
	if err := requireSnapshotDirectory(source, "replay runtime snapshot"); err != nil {
		return err
	}
	root, err := os.OpenRoot(source)
	if err != nil {
		return err
	}
	defer root.Close()
	return os.CopyFS(destination, root.FS())
}
