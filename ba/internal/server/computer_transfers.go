package server

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/daemonrpc"
	"golang.org/x/text/cases"
)

const (
	sessionTransfersPath = "/api/sessions/{session_id}/computers/{computer_ref}/transfers"
	sessionTransferPath  = sessionTransfersPath + "/{transfer_id}"
	daemonTransfersPath  = "/api/daemon/transfers/"
	daemonTransferPath   = daemonTransfersPath + "{transfer_id}"
)

type computerTransfers struct {
	store   *computerTransferStore
	daemons *daemonChannel
}

type transferComputer struct {
	id, label, bladeHome, workspace, lastSeen string
	enabled                                   bool
}

func (h *computerTransfers) operable(ctx context.Context, session, user, ref string) (transferComputer, *daemonRPCError) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	db := h.daemons.db
	var owner sql.NullString
	err := db.QueryRowContext(ctx, "SELECT user_id FROM sessions WHERE id=$1", session).Scan(&owner)
	if errors.Is(err, sql.ErrNoRows) {
		return transferComputer{}, &daemonRPCError{404, "Session not found"}
	}
	if err != nil {
		return transferDBError(ctx, err)
	}
	if !owner.Valid || owner.String != user {
		return transferComputer{}, &daemonRPCError{403, "Access denied"}
	}

	rows, err := db.QueryContext(ctx, `SELECT d.id,d.label,COALESCE(d.blade_home,''),COALESCE(d.workspace,''),
		COALESCE(d.last_seen_at,''),COALESCE(sc.enabled,TRUE)
		FROM daemon_instances d LEFT JOIN session_computers sc ON sc.daemon_id=d.id AND sc.session_id=$1
		WHERE d.user_id=$2 ORDER BY d.created_at,d.id`, session, user)
	if err != nil {
		return transferDBError(ctx, err)
	}
	defer rows.Close()

	ref = strings.TrimSpace(ref)
	fold := cases.Fold()
	foldedRef := fold.String(ref)
	var matches []transferComputer
	var exact transferComputer
	for rows.Next() {
		var c transferComputer
		if err := rows.Scan(&c.id, &c.label, &c.bladeHome, &c.workspace, &c.lastSeen, &c.enabled); err != nil {
			return transferDBError(ctx, err)
		}
		if c.id == ref {
			exact = c
			break
		}
		if ref != "" && fold.String(strings.TrimSpace(c.label)) == foldedRef {
			matches = append(matches, c)
		}
	}
	if err := rows.Err(); err != nil {
		return transferDBError(ctx, err)
	}
	safeRef := strings.Map(printableTransferRune, ref)
	if exact.id == "" {
		switch len(matches) {
		case 0:
			return exact, &daemonRPCError{404, fmt.Sprintf("找不到电脑「%s」，用 blade remote-computer list 看可用的名字，或用 --json 看 id", safeRef)}
		case 1:
			exact = matches[0]
		default:
			ids := make([]string, 0, len(matches))
			for _, c := range matches {
				ids = append(ids, c.id)
			}
			return exact, &daemonRPCError{409, fmt.Sprintf("有 %d 台电脑都叫「%s」，请改用 id 指定：%s", len(ids), safeRef, strings.Join(ids, "、"))}
		}
	}
	label := strings.Map(printableTransferRune, exact.label)
	if !exact.enabled {
		return exact, &daemonRPCError{403, fmt.Sprintf("电脑「%s」尚未在本次对话中启动，先运行 blade remote-computer start", label)}
	}
	seen, err := time.Parse(time.RFC3339Nano, exact.lastSeen)
	if err != nil {
		seen, err = time.Parse("2006-01-02T15:04:05.999999999", exact.lastSeen)
	}
	if err != nil || time.Since(seen) >= 90*time.Second {
		return exact, &daemonRPCError{409, fmt.Sprintf("电脑「%s」当前离线", label)}
	}
	return exact, nil
}

func printableTransferRune(r rune) rune {
	if unicode.IsPrint(r) {
		return r
	}
	return -1
}

func transferDBError(ctx context.Context, err error) (transferComputer, *daemonRPCError) {
	if errors.Is(ctx.Err(), context.DeadlineExceeded) || errors.Is(err, context.DeadlineExceeded) {
		return transferComputer{}, &daemonRPCError{504, "电脑信息查询超时"}
	}
	return transferComputer{}, &daemonRPCError{503, "暂时无法读取电脑信息"}
}

func transferWindowsPath(p string) bool {
	return strings.Contains(p, "\\") || len(p) >= 2 && p[1] == ':'
}

func (c transferComputer) anchor(p string) (string, *daemonRPCError) {
	home := strings.TrimSpace(c.bladeHome)
	if home == "" {
		home = c.workspace
	} else if transferWindowsPath(home) {
		home = strings.TrimRight(strings.ReplaceAll(home, "/", "\\"), "\\")
		if i := strings.LastIndexByte(home, '\\'); i >= 0 {
			home = home[:i]
			if len(home) == 2 && home[1] == ':' {
				home += "\\"
			}
		} else if len(home) >= 2 && home[1] == ':' {
			home = home[:2]
		} else {
			home = "."
		}
	} else {
		// PurePosixPath removes redundant separators and dots, but preserves ..
		home = strings.TrimRight(home, "/")
		if i := strings.LastIndexByte(home, '/'); i >= 0 {
			home = home[:i+1]
		} else if home == "" && strings.HasPrefix(strings.TrimSpace(c.bladeHome), "/") {
			home = "/"
		} else {
			home = "."
		}
	}
	p = strings.TrimSpace(p)
	switch p {
	case "", ".", "~":
		p = ""
	default:
		p = strings.TrimPrefix(p, "~/")
		if strings.HasPrefix(p, "/") || len(p) > 2 && p[1] == ':' {
			return p, nil
		}
		if home == "" {
			return "", &daemonRPCError{409, "这台电脑没有上报主目录，请用绝对路径"}
		}
	}
	if p == "" && strings.TrimSpace(c.bladeHome) == "" {
		return home, nil
	}
	sep := "/"
	if transferWindowsPath(home) {
		sep = "\\"
	}
	root := strings.ReplaceAll(home, "\\", "/")
	parts := strings.FieldsFunc(root+"/"+strings.ReplaceAll(p, "\\", "/"), func(r rune) bool { return r == '/' })
	parts = slices.DeleteFunc(parts, func(part string) bool { return part == "." })
	prefix := ""
	if strings.HasPrefix(root, "/") {
		prefix = sep
		if strings.HasPrefix(root, "//") && (sep == "\\" || !strings.HasPrefix(root, "///")) {
			prefix += sep
		}
	}
	result := prefix + strings.Join(parts, sep)
	if len(result) == 2 && result[1] == ':' && strings.HasPrefix(root, result+"/") {
		result += sep
	}
	return firstNonEmpty(result, "."), nil
}

func (h *computerTransfers) rpc(ctx context.Context, id, method string, params any) (json.RawMessage, *daemonRPCError) {
	c := h.daemons.connection(id)
	if c == nil {
		return nil, daemonDisconnected(id)
	}
	raw, _ := json.Marshal(params)
	frame, err := h.daemons.call(ctx, c, method, raw, 30*time.Second)
	if err != nil {
		if err.status == 410 {
			return nil, &daemonRPCError{410, "daemon_upgrade_required"}
		}
		return nil, err
	}
	if !frame.OK {
		return nil, &daemonRPCError{400, firstNonEmpty(frame.Error, "远程操作失败")}
	}
	return frame.Result, nil
}

func transferParams(t *computerTransfer) map[string]any {
	return map[string]any{
		"transfer_id": t.response.ID, "token": t.token, "path": t.response.RemotePath,
		"endpoint": daemonTransfersPath + t.response.ID, "size": t.response.Size, "chunk_size": transferChunk,
	}
}

var transferSpoolError = &daemonRPCError{503, "传输中转暂时不可用"}

func (h *computerTransfers) create(w http.ResponseWriter, r *http.Request, c transferComputer, user string) {
	var input struct {
		Direction  *string `json:"direction"`
		RemotePath *string `json:"remote_path"`
		Size       *int64  `json:"size"`
		SHA256     string  `json:"sha256"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	if err := decoder.Decode(&input); err != nil || input.Direction == nil || input.RemotePath == nil || decoder.Decode(new(any)) != io.EOF {
		writeDetailError(w, 422, "无效的传输参数")
		return
	}
	native, err := c.anchor(*input.RemotePath)
	if err != nil {
		writeDetailError(w, err.status, err.message)
		return
	}
	var size int64
	switch *input.Direction {
	case "pull":
		result, err := h.rpc(r.Context(), c.id, daemonrpc.MethodPathInfo, daemonrpc.PathParams{Path: native})
		if err != nil {
			writeDetailError(w, err.status, err.message)
			return
		}
		var info daemonrpc.PathInfo
		if json.Unmarshal(result, &info) != nil {
			writeDetailError(w, 503, "无法读取远程文件信息")
			return
		}
		if !info.Exists {
			writeDetailError(w, 404, "文件不存在")
			return
		}
		if info.IsDir {
			writeDetailError(w, 400, "这是一个目录。先在那台电脑上 exec 打包成单个文件再传")
			return
		}
		if info.Size != nil {
			size = *info.Size
		}
	case "push":
		if input.Size == nil {
			writeDetailError(w, 400, "push 需要声明 size")
			return
		}
		size = *input.Size
	default:
		writeDetailError(w, 400, "未知的传输方向："+*input.Direction)
		return
	}
	if size > transferMax {
		writeDetailError(w, 413, fmt.Sprintf("文件 %d MB，超过 2 GB 上限", size>>20))
		return
	}
	if size < 0 {
		writeDetailError(w, 400, "文件大小不能为负数")
		return
	}
	t, createErr := h.store.create(r.PathValue("session_id"), user, c.id, *input.Direction, native, size, input.SHA256)
	if createErr != nil {
		writeDetailError(w, transferSpoolError.status, transferSpoolError.message)
		return
	}
	if *input.Direction == "pull" {
		params := transferParams(t)
		delete(params, "size")
		if _, err := h.rpc(r.Context(), c.id, "transfer_push", params); err != nil {
			t.mu.Lock()
			_ = h.store.remove(t)
			t.mu.Unlock()
			writeDetailError(w, err.status, strings.ReplaceAll(err.message, t.token, "[redacted]"))
			return
		}
	}
	t.mu.Lock()
	response := t.response
	t.mu.Unlock()
	writeJSON(w, 200, response)
}

func (h *computerTransfers) session(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserIDFromContext(r.Context())
	c, err := h.operable(r.Context(), r.PathValue("session_id"), user, r.PathValue("computer_ref"))
	if err != nil {
		writeDetailError(w, err.status, err.message)
		return
	}
	if !h.store.ready.Load() {
		writeDetailError(w, transferSpoolError.status, transferSpoolError.message)
		return
	}
	id := r.PathValue("transfer_id")
	if id == "" {
		h.create(w, r, c, user)
		return
	}
	t := h.store.get(id)
	if t == nil || t.user != user || t.session != r.PathValue("session_id") {
		writeDetailError(w, 404, "传输不存在")
		return
	}
	if t.daemon != c.id {
		writeDetailError(w, 404, "传输不属于这台电脑")
		return
	}
	h.operate(w, r, t, false)
}

func (h *computerTransfers) ticket(w http.ResponseWriter, r *http.Request) {
	auth.ApplyCORS(w, r)
	q := r.URL.Query()
	if !q.Has("token") {
		writeDetailError(w, 422, "缺少 token")
		return
	}
	t := h.store.get(r.PathValue("transfer_id"))
	if t == nil || subtle.ConstantTimeCompare([]byte(t.token), []byte(q.Get("token"))) != 1 {
		writeDetailError(w, 404, "传输不存在或票据无效")
		return
	}
	h.operate(w, r, t, true)
}

func (h *computerTransfers) operate(w http.ResponseWriter, r *http.Request, t *computerTransfer, ticket bool) {
	action := path.Base(r.URL.Path)
	if action == t.response.ID {
		action = ""
	}
	expected := "push"
	if action == "chunk" && ticket || action == "content" && !ticket {
		expected = "pull"
	}
	if (action == "chunk" || action == "content" || action == "commit" || action == "complete") && t.response.Direction != expected {
		writeDetailError(w, 400, "此操作仅支持 "+expected+" 方向")
		return
	}

	var offset, length int64
	var data []byte
	if action == "chunk" || action == "content" {
		q := r.URL.Query()
		var err error
		if q.Has("offset") || action == "chunk" {
			offset, err = strconv.ParseInt(q.Get("offset"), 10, 64)
			if err != nil {
				writeDetailError(w, 422, "offset 必须是整数")
				return
			}
		}
		if action == "content" {
			length = transferChunk
			if q.Has("length") {
				length, err = strconv.ParseInt(q.Get("length"), 10, 64)
				if err != nil {
					writeDetailError(w, 422, "length 必须是整数")
					return
				}
			}
		} else {
			limit := int64(transferChunk)
			if offset >= 0 {
				limit = min(limit, max(0, t.response.Size-offset))
			}
			if r.ContentLength > limit {
				writeDetailError(w, 413, fmt.Sprintf("单块最多 %d 字节", limit))
				return
			}
			data, err = io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
			var tooLarge *http.MaxBytesError
			if errors.As(err, &tooLarge) {
				writeDetailError(w, 413, fmt.Sprintf("单块最多 %d 字节", limit))
				return
			}
			if err != nil || r.ContentLength >= 0 && int64(len(data)) != r.ContentLength {
				writeDetailError(w, 400, "请求体长度不匹配")
				return
			}
		}
	}

	t.mu.Lock()
	if t.deleted {
		t.mu.Unlock()
		writeDetailError(w, 404, "传输不存在")
		return
	}
	t.touched = time.Now()
	if action == "commit" {
		h.commit(w, r, t) // Releases t.mu before waiting for the daemon.
		return
	}
	var failure *daemonRPCError
	switch action {
	case "chunk":
		failure = t.appendChunk(offset, data)
	case "content":
		data, failure = t.readChunk(offset, length, ticket)
	case "complete":
		if t.response.State == "delivering" {
			t.mark("done", "")
		} else if t.response.State == "uploading" {
			failure = &daemonRPCError{409, "传输尚未提交"}
		}
	case "failed":
		if t.response.State == "uploading" || t.response.State == "delivering" {
			reason := firstNonEmpty(r.URL.Query().Get("reason"), "远程电脑报告传输失败")
			t.mark("failed", strings.ReplaceAll(reason, t.token, "[redacted]"))
		}
	case "":
		if r.Method == http.MethodDelete {
			if err := h.store.remove(t); err != nil {
				failure = transferSpoolError
			}
		}
	}
	response := t.response
	t.mu.Unlock()

	switch {
	case failure != nil:
		writeDetailError(w, failure.status, failure.message)
	case r.Method == http.MethodDelete:
		w.WriteHeader(204)
	case action == "content":
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Length", strconv.Itoa(len(data)))
		_, _ = w.Write(data)
	default:
		writeJSON(w, 200, response)
	}
}

func (t *computerTransfer) appendChunk(offset int64, data []byte) *daemonRPCError {
	if t.response.State != "uploading" {
		// A zero-byte pull is finalized by an empty chunk. Its retry is a no-op.
		if t.response.State == "ready" && offset == t.response.Received && len(data) == 0 {
			return nil
		}
		return &daemonRPCError{409, "传输已结束或已提交，不能继续写入"}
	}
	if offset != t.response.Received {
		return &daemonRPCError{409, fmt.Sprintf("块的位置对不上：期望从 %d 开始，收到 %d", t.response.Received, offset)}
	}
	f, err := os.OpenFile(t.path, os.O_WRONLY, 0)
	if err != nil {
		return transferSpoolError
	}
	_, err = f.WriteAt(data, offset)
	if err != nil {
		if f.Truncate(offset) != nil {
			t.mark("failed", transferSpoolError.message)
		}
	}
	closeErr := f.Close()
	if err != nil || closeErr != nil {
		if closeErr != nil {
			t.mark("failed", transferSpoolError.message)
		}
		return transferSpoolError
	}
	t.response.Received += int64(len(data))
	if t.response.Direction == "pull" && t.response.Received == t.response.Size {
		valid, err := t.verify()
		switch {
		case err != nil:
			t.mark("failed", transferSpoolError.message)
			return transferSpoolError
		case !valid:
			t.mark("failed", "校验和不匹配")
		default:
			t.mark("ready", "")
		}
	}
	return nil
}

func (t *computerTransfer) readChunk(offset, length int64, ticket bool) ([]byte, *daemonRPCError) {
	if !ticket && t.response.State != "ready" {
		return nil, &daemonRPCError{409, "还没准备好（" + t.response.State + "）"}
	}
	if offset < 0 || offset > t.response.Size {
		return nil, &daemonRPCError{416, "位置超出文件范围"}
	}
	f, err := os.Open(t.path)
	if err != nil {
		return nil, transferSpoolError
	}
	defer f.Close()
	data := make([]byte, min(max(0, length), transferChunk, max(0, t.response.Received-offset)))
	if len(data) > 0 {
		if _, err := f.ReadAt(data, offset); err != nil {
			return nil, transferSpoolError
		}
	}
	return data, nil
}

func (h *computerTransfers) commit(w http.ResponseWriter, r *http.Request, t *computerTransfer) {
	if t.response.State != "uploading" {
		response := t.response
		t.mu.Unlock()
		writeJSON(w, 200, response)
		return
	}
	if t.response.Received != t.response.Size {
		response := t.response
		t.mu.Unlock()
		writeDetailError(w, 409, fmt.Sprintf("内容不完整：已收到 %d / %d", response.Received, response.Size))
		return
	}
	valid, err := t.verify()
	if err != nil || !valid {
		failure := transferSpoolError
		if err == nil {
			failure = &daemonRPCError{409, "校验和不匹配，内容在传输中损坏了"}
		}
		t.mark("failed", failure.message)
		t.mu.Unlock()
		writeDetailError(w, failure.status, failure.message)
		return
	}
	t.mark("delivering", "")
	params := transferParams(t)
	t.mu.Unlock()
	_, failure := h.rpc(r.Context(), t.daemon, "transfer_pull", params)
	t.mu.Lock()
	if failure != nil && !t.deleted && t.response.State == "delivering" {
		t.mark("failed", strings.ReplaceAll(failure.message, t.token, "[redacted]"))
	}
	response, deleted := t.response, t.deleted
	t.mu.Unlock()
	switch {
	case deleted:
		writeDetailError(w, 404, "传输不存在")
	case failure != nil && response.State != "done":
		writeDetailError(w, failure.status, strings.ReplaceAll(failure.message, t.token, "[redacted]"))
	default:
		writeJSON(w, 200, response)
	}
}
