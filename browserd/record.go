package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image/jpeg"
	"log"
	"math"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const (
	recordQuality    = 85
	recordCaptureMax = 2560
	recordOutputMax  = 1280
	recordEveryNth   = 2
	recordOutFPS     = 10
	recordCRF        = 22
	recordGOP        = recordOutFPS * 12

	recordMinFrameSec  = 0.04
	recordMaxFrameSec  = 0.50
	recordTailFrameSec = 0.50

	recordStopGrace = 500 * time.Millisecond

	recordTmpPrefix = "blade-browserd-rec-"
)

var (
	recordRoot    = envOr("BROWSERD_RECORD_ROOT", "/root")
	recordTmpRoot = envOr("BROWSERD_RECORD_TMP", "/tmp/blade-browserd-record")

	recordMaxDuration = envDuration("BROWSERD_RECORD_MAX", 10*time.Minute)
	recordIdleTimeout = envDuration("BROWSERD_RECORD_IDLE", 60*time.Second)
)

type frameMeta struct {
	path string
	at   time.Time
	w, h int
}

type recordResult struct {
	Path  string `json:"path"`
	Bytes int64  `json:"bytes"`
	// DurationMs 是**视频本身的播放时长**，不是录了多久的墙上时间——间隙折叠之后
	// 两者差很多（50 秒的测试可能录成 6 秒视频）。用户要开的是这个视频，所以给他
	// 视频的长度。
	DurationMs int64  `json:"duration_ms"`
	Frames     int    `json:"frames"`
	StopReason string `json:"stop_reason"`
}

type recorder struct {
	session string
	path    string
	dir     string
	started time.Time

	stop      chan struct{}
	finished  chan struct{}
	stopOnce  sync.Once
	ready     chan struct{}
	readyOnce sync.Once
	wake      chan struct{}

	frames []frameMeta

	mu         sync.Mutex
	capturing  bool
	lastFrame  time.Time
	frameCount int
	reason     string
	result     recordResult
	err        error
}

var (
	recMu     sync.Mutex
	recActive = map[string]*recorder{}
)

func recordSessionKey(session string) string {
	if session == "" {
		return "__anon__"
	}
	return session
}

func cleanRecordTmp() {
	entries, err := os.ReadDir(recordTmpRoot)
	if err != nil {
		return
	}
	for _, e := range entries {
		if e.IsDir() && strings.HasPrefix(e.Name(), recordTmpPrefix) {
			_ = os.RemoveAll(filepath.Join(recordTmpRoot, e.Name()))
		}
	}
}

func resolveRecordPath(root, raw string) (string, error) {
	if strings.TrimSpace(raw) == "" {
		return "", fmt.Errorf("缺少输出路径")
	}
	if !filepath.IsAbs(raw) {
		return "", fmt.Errorf("输出路径必须是绝对路径: %s", raw)
	}
	p := filepath.Clean(raw)
	if !underPath(filepath.Clean(root), p) {
		return "", fmt.Errorf("输出路径必须在 %s 内: %s", root, p)
	}
	if !strings.EqualFold(filepath.Ext(p), ".mp4") {
		p += ".mp4"
	}
	return p, nil
}

func underPath(dir, p string) bool {
	sep := string(filepath.Separator)
	if dir == sep {
		return len(p) > 1 && strings.HasPrefix(p, sep)
	}
	return strings.HasPrefix(p, dir+sep)
}

func frameDurations(frames []frameMeta) []float64 {
	out := make([]float64, len(frames))
	for i := range frames {
		if i == len(frames)-1 {
			out[i] = recordTailFrameSec
			continue
		}
		d := frames[i+1].at.Sub(frames[i].at).Seconds()
		switch {
		case d < recordMinFrameSec:
			d = recordMinFrameSec
		case d > recordMaxFrameSec:
			d = recordMaxFrameSec
		}
		out[i] = d
	}
	return out
}

func videoSeconds(frames []frameMeta) float64 {
	var total float64
	for _, d := range frameDurations(frames) {
		total += d
	}
	return total
}

func totalVideoSeconds(frames []frameMeta) float64 {
	var total float64
	for _, part := range splitBySize(frames) {
		total += videoSeconds(part)
	}
	return total
}

// concatList 生成 ffmpeg concat demuxer 清单。末帧要再出现一次（不带 duration）——
// concat demuxer 的既定行为：最后一个 file 的 duration 指令不生效，必须重复该文件
// 才能让末帧按指定时长呈现，否则末帧只占一个输出帧时间。
func concatList(frames []frameMeta) string {
	if len(frames) == 0 {
		return ""
	}
	durs := frameDurations(frames)
	var b strings.Builder
	for i, f := range frames {
		fmt.Fprintf(&b, "file '%s'\nduration %.3f\n", f.path, durs[i])
	}
	fmt.Fprintf(&b, "file '%s'\n", frames[len(frames)-1].path)
	return b.String()
}

func splitBySize(frames []frameMeta) [][]frameMeta {
	var parts [][]frameMeta
	for _, f := range frames {
		if n := len(parts); n > 0 {
			last := parts[n-1]
			if prev := last[len(last)-1]; prev.w == f.w && prev.h == f.h {
				parts[n-1] = append(last, f)
				continue
			}
		}
		parts = append(parts, []frameMeta{f})
	}
	return parts
}

func outputSize(w, h int) (int, int) {
	if w <= 0 || h <= 0 {
		return 2, 2
	}
	scale := math.Min(1, float64(recordOutputMax)/float64(max(w, h)))
	outW := max(2, int(math.Round(float64(w)*scale)))
	outH := max(2, int(math.Round(float64(h)*scale)))
	outW -= outW % 2
	outH -= outH % 2
	return outW, outH
}

func sameAspect(w1, h1, w2, h2 int) bool {
	if w1 <= 0 || h1 <= 0 || w2 <= 0 || h2 <= 0 {
		return false
	}
	a := float64(w1) / float64(h1)
	b := float64(w2) / float64(h2)
	return math.Abs(a-b)/a <= 0.002
}

func encodeFilter(outW, outH int) string {
	return fmt.Sprintf("scale=%d:%d:flags=lanczos,format=yuv420p", outW, outH)
}

func encodeFrames(dir, out string, frames []frameMeta, outW, outH int) error {
	listPath := filepath.Join(dir, "frames-"+filepath.Base(out)+".txt")
	if err := os.WriteFile(listPath, []byte(concatList(frames)), 0o600); err != nil {
		return err
	}
	defer os.Remove(listPath)
	cmd := exec.Command("ffmpeg",
		"-hide_banner", "-loglevel", "error", "-y",
		"-f", "concat", "-safe", "0", "-i", listPath,
		"-vf", encodeFilter(outW, outH),
		"-r", strconv.Itoa(recordOutFPS),
		"-c:v", "libx264", "-preset", "veryfast",
		"-crf", strconv.Itoa(recordCRF),
		"-g", strconv.Itoa(recordGOP),
		"-an", "-f", "mp4", "-movflags", "+faststart", out,
	)
	if msg, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("编码失败: %v: %s", err, strings.TrimSpace(string(msg)))
	}
	return nil
}

func concatParts(dir, out string, parts []string) error {
	var b strings.Builder
	for _, p := range parts {
		fmt.Fprintf(&b, "file '%s'\n", p)
	}
	listPath := filepath.Join(dir, "parts.txt")
	if err := os.WriteFile(listPath, []byte(b.String()), 0o600); err != nil {
		return err
	}
	cmd := exec.Command("ffmpeg",
		"-hide_banner", "-loglevel", "error", "-y",
		"-f", "concat", "-safe", "0", "-i", listPath,
		"-c", "copy", "-f", "mp4", "-movflags", "+faststart", out,
	)
	if msg, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("拼接失败: %v: %s", err, strings.TrimSpace(string(msg)))
	}
	return nil
}

func encodeAll(dir, outPath string, frames []frameMeta) error {
	if len(frames) == 0 {
		return fmt.Errorf("没有录到任何画面")
	}
	if err := os.MkdirAll(filepath.Dir(outPath), 0o755); err != nil {
		return fmt.Errorf("创建输出目录失败: %w", err)
	}
	tmp, err := os.CreateTemp(filepath.Dir(outPath), ".blade-recording-*.mp4")
	if err != nil {
		return fmt.Errorf("创建录屏临时文件失败: %w", err)
	}
	part := tmp.Name()
	_ = tmp.Close()

	parts := splitBySize(frames)
	outW, outH := outputSize(frames[0].w, frames[0].h)
	if len(parts) == 1 {
		err = encodeFrames(dir, part, frames, outW, outH)
	} else {
		var segs []string
		for i, p := range parts {
			seg := filepath.Join(dir, fmt.Sprintf("seg-%04d.mp4", i))
			if err = encodeFrames(dir, seg, p, outW, outH); err != nil {
				break
			}
			segs = append(segs, seg)
		}
		if err == nil {
			err = concatParts(dir, part, segs)
		}
	}
	if err != nil {
		_ = os.Remove(part)
		return err
	}
	if err := os.Rename(part, outPath); err != nil {
		_ = os.Remove(part)
		return fmt.Errorf("落盘录屏失败: %w", err)
	}
	return nil
}

func foreignTab(session, tabID string) bool {
	if session == "" || tabID == "" {
		return false
	}
	owner := tabOwners.ownerOf(tabID)
	return owner != "" && owner != session
}

func sessionRecordTarget(session string) string {
	pages := sessionPages(session)
	front, _ := frontSnapshot()
	for _, p := range pages {
		if p.ID == front && p.WebSocketDebuggerURL != "" {
			return front
		}
	}
	if len(pages) == 1 && pages[0].WebSocketDebuggerURL != "" {
		return pages[0].ID
	}
	return ""
}

func startRecorder(session, outPath string) (*recorder, error) {
	dir, err := os.MkdirTemp(recordTmpRoot, recordTmpPrefix)
	if err != nil {
		return nil, fmt.Errorf("创建录屏临时目录失败: %w", err)
	}
	r := &recorder{
		session:   session,
		path:      outPath,
		dir:       dir,
		started:   time.Now(),
		capturing: true,
		stop:      make(chan struct{}),
		finished:  make(chan struct{}),
		ready:     make(chan struct{}),
		wake:      make(chan struct{}, 1),
	}
	r.lastFrame = r.started
	go r.run()
	return r, nil
}

func (r *recorder) run() {
	defer r.finalize()
	for {
		select {
		case <-r.stop:
			r.setReason("智能体主动停止")
			return
		default:
		}
		if reason, over := r.overLimit(); over {
			r.setReason(reason)
			return
		}
		tid, _ := frontSnapshot()
		if tid == "" || !targetExists(tid) || foreignTab(r.session, tid) {
			if r.sleep(time.Second) {
				r.setReason("智能体主动停止")
				return
			}
			continue
		}
		r.streamFrom(tid)
	}
}

func (r *recorder) shouldDetach(tid string) bool {
	front, _ := frontSnapshot()
	return front != tid || foreignTab(r.session, tid)
}

func (r *recorder) sleep(d time.Duration) bool {
	select {
	case <-r.stop:
		return true
	case <-time.After(d):
		return false
	}
}

func (r *recorder) overLimit() (string, bool) {
	if recordMaxDuration > 0 && time.Since(r.started) >= recordMaxDuration {
		return fmt.Sprintf("达到单次录制上限 %s", recordMaxDuration), true
	}
	r.mu.Lock()
	last := r.lastFrame
	r.mu.Unlock()
	if recordIdleTimeout > 0 && time.Since(last) >= recordIdleTimeout {
		return fmt.Sprintf("连续 %s 无画面变化", recordIdleTimeout), true
	}
	if manualControl.active(r.session) {
		return "用户接管浏览器", true
	}
	return "", false
}

func (r *recorder) streamFrom(tid string) {
	wsURL, err := targetWS(tid)
	if err != nil {
		_ = r.sleep(time.Second)
		return
	}
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		_ = r.sleep(time.Second)
		return
	}
	defer conn.Close()
	defer trackCDPConn()()
	cdpConn := &cdp{ws: conn}
	cdpConn.send("Page.enable", nil)
	cdpConn.send("Page.addScriptToEvaluateOnNewDocument", map[string]any{"source": cursorScript})
	cdpConn.send("Runtime.evaluate", map[string]any{"expression": cursorScript})
	screencastReqID := cdpConn.sendID("Page.startScreencast", map[string]any{
		"format": "jpeg", "quality": recordQuality,
		"maxWidth": recordCaptureMax, "maxHeight": recordCaptureMax,
		"everyNthFrame": recordEveryNth,
	})

	watchDone := make(chan struct{})
	defer close(watchDone)
	go func() {
		t := time.NewTicker(time.Second)
		defer t.Stop()
		detach := func() bool {
			if r.shouldDetach(tid) {
				_ = conn.Close()
				return true
			}
			return false
		}
		for {
			select {
			case <-watchDone:
				return
			case <-r.stop:
				time.Sleep(recordStopGrace)
				_ = conn.Close()
				return
			case <-r.wake:
				if detach() {
					return
				}
			case <-t.C:
				if _, over := r.overLimit(); over {
					_ = conn.Close()
					return
				}
				if detach() {
					return
				}
			}
		}
	}()

	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			return
		}
		var msg struct {
			ID    int `json:"id"`
			Error *struct {
				Message string `json:"message"`
			} `json:"error"`
			Method string `json:"method"`
			Params struct {
				Data      string `json:"data"`
				SessionID int    `json:"sessionId"`
			} `json:"params"`
		}
		if json.Unmarshal(data, &msg) != nil {
			continue
		}
		if msg.Method != "Page.screencastFrame" {
			// startScreencast 的回包。**只有成功的回包才算就绪**：Chrome 也会用同一个
			// 请求 id 回协议错误（比如选中的 target 正在关闭），那时采集根本没开始，
			// 标成就绪就等于让 RecordStart 报一个假的成功。
			if msg.ID != 0 && msg.ID == screencastReqID {
				if msg.Error != nil {
					log.Printf("录屏启动采集被拒 session=%s target=%s: %s",
						r.session, tid, msg.Error.Message)
					return
				}
				r.markReady()
			}
			continue
		}
		r.markReady()
		cdpConn.send("Page.screencastFrameAck", map[string]any{"sessionId": msg.Params.SessionID})
		raw, derr := base64.StdEncoding.DecodeString(msg.Params.Data)
		if derr != nil {
			continue
		}
		cfg, derr := jpeg.DecodeConfig(bytes.NewReader(raw))
		if derr != nil || cfg.Width <= 0 || cfg.Height <= 0 {
			continue
		}
		if len(r.frames) > 0 && !sameAspect(r.frames[0].w, r.frames[0].h, cfg.Width, cfg.Height) {
			r.setReason("页面宽高比发生变化，录屏已自动结束")
			r.stopOnce.Do(func() { close(r.stop) })
			return
		}
		touchBusy()

		fp := filepath.Join(r.dir, fmt.Sprintf("f-%08d.jpg", len(r.frames)+1))
		if werr := os.WriteFile(fp, raw, 0o600); werr != nil {
			log.Printf("录屏帧落盘失败 session=%s: %v", r.session, werr)
			continue
		}
		r.frames = append(r.frames, frameMeta{
			path: fp, at: time.Now(),
			w: cfg.Width, h: cfg.Height,
		})
		r.mu.Lock()
		r.lastFrame = time.Now()
		r.frameCount = len(r.frames)
		r.mu.Unlock()
	}
}

func (r *recorder) markReady() {
	r.readyOnce.Do(func() { close(r.ready) })
}

func (r *recorder) awaitReady(timeout time.Duration) bool {
	select {
	case <-r.ready:
		return true
	case <-r.finished:
		return false
	case <-time.After(timeout):
		return false
	}
}

func (r *recorder) finalize() {
	defer close(r.finished)
	r.mu.Lock()
	reason := r.reason
	r.mu.Unlock()

	err := encodeAll(r.dir, r.path, r.frames)
	res := recordResult{
		Path:       r.path,
		DurationMs: int64(totalVideoSeconds(r.frames) * 1000),
		Frames:     len(r.frames),
		StopReason: reason,
	}
	if err == nil {
		if st, serr := os.Stat(r.path); serr == nil {
			res.Bytes = st.Size()
		}
	}
	_ = os.RemoveAll(r.dir)

	r.mu.Lock()
	r.result, r.err = res, err
	r.mu.Unlock()

	recMu.Lock()
	if key := recordSessionKey(r.session); recActive[key] == r {
		delete(recActive, key)
	}
	recMu.Unlock()

	if err != nil {
		log.Printf("录屏封盘失败 session=%s: %v", r.session, err)
		recordingFinalizeErrMu.Lock()
		recordingFinalizeErrors[r.session] = err.Error()
		recordingFinalizeErrMu.Unlock()
		return
	}
	log.Printf("录屏完成 session=%s path=%s 帧=%d 大小=%dKB 原因=%s",
		r.session, r.path, res.Frames, res.Bytes/1024, reason)
}

func (r *recorder) setReason(reason string) {
	r.mu.Lock()
	r.capturing = false
	if r.reason == "" {
		r.reason = reason
	}
	r.mu.Unlock()
}

// Stop 请求停止并等封盘完成。幂等：重复调用都等到同一个结果。
func (r *recorder) Stop(reason string) (recordResult, error) {
	r.setReason(reason)
	r.stopOnce.Do(func() { close(r.stop) })
	<-r.finished
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.result, r.err
}

func notifyFrontChanged() {
	recMu.Lock()
	defer recMu.Unlock()
	for _, rec := range recActive {
		select {
		case rec.wake <- struct{}{}:
		default:
		}
	}
}

func sessionHasActiveRecording(session string) bool {
	recMu.Lock()
	rec := recActive[recordSessionKey(session)]
	recMu.Unlock()
	return rec != nil && rec.isCapturing()
}

func hasActiveRecording() bool {
	recMu.Lock()
	active := make([]*recorder, 0, len(recActive))
	for _, rec := range recActive {
		active = append(active, rec)
	}
	recMu.Unlock()
	for _, rec := range active {
		if rec.isCapturing() {
			return true
		}
	}
	return false
}

func (r *recorder) isCapturing() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.capturing
}

func recordingStatus(session string) map[string]any {
	recMu.Lock()
	rec := recActive[recordSessionKey(session)]
	recMu.Unlock()
	if rec == nil {
		return withFinalizeError(session, map[string]any{"recording": false})
	}
	rec.mu.Lock()
	capturing := rec.capturing
	frames := rec.frameCount
	rec.mu.Unlock()
	if !capturing {
		return withFinalizeError(session, map[string]any{"recording": false})
	}
	return withFinalizeError(session, map[string]any{
		"recording":  true,
		"path":       rec.path,
		"elapsed_ms": time.Since(rec.started).Milliseconds(),
		"frames":     frames,
	})
}

func withFinalizeError(session string, status map[string]any) map[string]any {
	recordingFinalizeErrMu.Lock()
	if errMsg, ok := recordingFinalizeErrors[session]; ok {
		status["finalize_error"] = errMsg
	}
	recordingFinalizeErrMu.Unlock()
	return status
}

func clearFinalizeError(session, delivered string) {
	recordingFinalizeErrMu.Lock()
	if recordingFinalizeErrors[session] == delivered {
		delete(recordingFinalizeErrors, session)
	}
	recordingFinalizeErrMu.Unlock()
}

func stopAllRecordings(reason string) {
	recMu.Lock()
	active := make([]*recorder, 0, len(recActive))
	for _, r := range recActive {
		active = append(active, r)
	}
	recMu.Unlock()
	for _, r := range active {
		if _, err := r.Stop(reason); err != nil {
			log.Printf("兜底封盘失败 session=%s: %v", r.session, err)
		}
	}
}

// RecordStart 开始录制。前置校验全部在这里做完并立即返回错误——不能先录一堆帧
// 最后才失败。
func RecordStart(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	session := r.URL.Query().Get("session")
	if manualControl.active(session) {
		writeErr(w, http.StatusConflict, "用户正在接管浏览器，暂不能开始录制，请等接管结束后重试")
		return
	}
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		writeErr(w, http.StatusPreconditionFailed, "沙盒内没有 ffmpeg，无法录屏")
		return
	}
	var body struct {
		Path string `json:"path"`
		// target 是智能体当前在操作的标签。带上它，第一帧就录在对的页面上。
		Target string `json:"target"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "请求体不是合法 JSON")
		return
	}
	outPath, err := resolveRecordPath(recordRoot, body.Path)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	key := recordSessionKey(session)

	if err := ensureChrome(r.Context()); err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	target := body.Target
	if target == "" || !targetExists(target) || foreignTab(session, target) {
		target = sessionRecordTarget(session)
	}
	if target == "" {
		writeErr(w, http.StatusServiceUnavailable,
			"没有可录制的标签页（或不确定要录哪个），先用 chrome goto / chrome --tab "+
				"选定要测的页面再开始录屏")
		return
	}
	if err := activateTab(target); err != nil {
		writeErr(w, http.StatusBadGateway, "没能切到要录的标签页，请重试: "+err.Error())
		return
	}

	if err := os.MkdirAll(recordTmpRoot, 0o700); err != nil {
		writeErr(w, http.StatusInternalServerError, "创建录屏临时目录失败: "+err.Error())
		return
	}
	if err := os.MkdirAll(filepath.Dir(outPath), 0o755); err != nil {
		writeErr(w, http.StatusBadRequest, "创建输出目录失败: "+err.Error())
		return
	}

	recMu.Lock()
	if cur, ok := recActive[key]; ok {
		recMu.Unlock()
		writeErr(w, http.StatusConflict, "已有录制在进行中: "+cur.path)
		return
	}
	rec, err := startRecorder(session, outPath)
	if err != nil {
		recMu.Unlock()
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	recActive[key] = rec
	recMu.Unlock()

	if !rec.awaitReady(5 * time.Second) {
		_, _ = rec.Stop("附着录制目标超时")
		writeErr(w, http.StatusServiceUnavailable,
			"没能开始采集，请确认页面已打开后重试")
		return
	}
	log.Printf("录屏开始 session=%s path=%s", session, outPath)
	writeData(w, map[string]any{"path": outPath, "started": true})
}

// RecordStop 结束录制并返回产出统计。
func RecordStop(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	session := r.URL.Query().Get("session")
	res, err := stopRecordingForSession(session, "智能体主动停止")
	if err != nil {
		if err == errNoActiveRecording {
			writeErr(w, http.StatusNotFound,
				"当前没有进行中的录制。录屏可能已经自动结束（超过时长上限、长时间没有画面变化），"+
					"去你 start 时指定的路径上看有没有文件")
			return
		}
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeData(w, res)
}

var errNoActiveRecording = errors.New("没有进行中的录制")

func stopRecordingForSession(session, reason string) (recordResult, error) {
	key := recordSessionKey(session)
	recMu.Lock()
	rec := recActive[key]
	recMu.Unlock()
	if rec == nil {
		return recordResult{}, errNoActiveRecording
	}
	return rec.Stop(reason)
}

// RecordStatus 报告本会话是否在录、录了多久。
func RecordStatus(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	session := r.URL.Query().Get("session")
	status := recordingStatus(session)
	deliveredErr, _ := status["finalize_error"].(string)
	w.Header().Set("Content-Type", "application/json")
	err := json.NewEncoder(w).Encode(map[string]any{"data": status})
	if err == nil && deliveredErr != "" {
		clearFinalizeError(session, deliveredErr)
	}
}
