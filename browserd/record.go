// record.go：把沙盒浏览器的操作过程录成 mp4，供用户回看验证智能体的测试结论。
//
// 由沙盒内的智能体经 chrome CLI 显式启停（chrome record start/stop）。工具层面的
// 能力：说录就录、说停就停，不参与"测试是否通过""哪段值得留"这类判断，输出路径也
// 由智能体自己给。设计文档见 docs/specs/260730-browser-recording/design.md。
//
// # 录哪个标签：录浏览器**当前显示的那一个**，没有别的选项
//
// Chrome 不渲染后台标签，对着后台标签 startScreencast 一帧都不出（实测：动画页在
// 后台，4 秒 0 帧）。所以"录哪个标签"根本不是一个需要决策的问题——物理上只有前台
// 那个能录。frontSnapshot() 已经是 browserd 里"谁在前台"的唯一记录（activate /
// navigate / newTab 都会 markFront，镜像面板的跟随也读它），录制跟着它走即可：
// 智能体操作哪个标签，chrome-cli 就会激活哪个，录制自然跟过去。
//
// 由此本文件里**没有**会话→目标的登记表、没有焦点上报接口、没有目标交接。
// 固有限制（不打算绕）：同一容器里多个会话共用一个 Chrome，同时录屏会互相抢前台。
// 这是屏幕录制的物理限制，不是实现细节。
//
// # 与镜像面板（screencast.go）的关系
//
// 各走一条独立 CDP 连接、各自 startScreencast。screencast 是 CDP session 级的，
// 两路参数互不干扰（已实测：everyNthFrame=1 的镜像收 12 帧、everyNthFrame=2 的
// 录制同期收 6 帧）。这么分的理由：
//
//   - 录制不能依赖观看端。/stream 的 screencast 只在前端连上时才启动，而用户很可能
//     全程没打开面板；
//   - 录制参数必须与观看端的自适应阶梯（ladder）解耦，否则用户网差降到「省流」档时，
//     永久留档的录屏就是一段马赛克；
//   - 录制帧管线不复用 screencast.go；镜像连接只在现有心跳里展示录屏状态。
//
// 录制只收帧、只 ack，绝不发 Emulation.*：视口归镜像面板和 chrome-cli 管。
// 唯一的例外是 cursorScript（虚拟光标 + 点击涟漪）：它必须由录制连接自己注入一遍，
// 因为原本只有 StreamHandler 注入它，而"没人打开面板时也留下过程"正是录屏的意义。
// 脚本自带 __bladeCur 幂等守卫，两边同时注入不会画两份。
//
// # 省体积靠空闲间隙截断，不牺牲文字可读性
//
// CDP screencast 是变化驱动的，页面不动就不产帧，所以智能体等页面加载/等网络的那些
// 秒里一帧都没有。编码时给每帧单独指定时长（= 下一帧到达时刻 − 本帧到达时刻）并钳到
// 0.5s 上限，10 分钟的测试通常只保留真正发生变化的几分钟。采集允许最长边到 2560，
// 封盘时按首帧比例缩到最长边 1280，绝不补黑边或裁剪；为满足 yuv420p 的偶数尺寸要求，
// 输出边长最多向下调整一个像素。JPEG 采集和 H.264 封盘都使用保留网页文字边缘的温和
// 压缩，文件大小服从可读性。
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

// 录制参数（固定值，不随观看端画质档变化）。
const (
	recordQuality    = 85                // 采集 JPEG 质量；先保住文字边缘，再交给 H.264 做帧间压缩
	recordCaptureMax = 2560              // 两个方向各自的采集上限；覆盖 2x 桌面和常见 3x 手机视口
	recordOutputMax  = 1280              // 成品最长边；保持首帧比例，不用固定画布制造黑边
	recordEveryNth   = 2                 // 抽帧：约 10fps 上限
	recordOutFPS     = 10                // 输出帧率（CFR，兼容性最好）
	recordCRF        = 22                // H.264 温和压缩；避免 JPEG 帧在二次有损编码后文字发虚
	recordGOP        = recordOutFPS * 12 // 12 秒一个关键帧，兼顾屏幕内容压缩与拖动回看的响应

	// 每帧时长的钳位区间。上限 0.5s 就是「空闲间隙截断」，省体积的主要来源。
	recordMinFrameSec = 0.04
	recordMaxFrameSec = 0.50
	// 末帧没有后继帧可以算时长，固定给 0.5s，让最终画面停留可见。
	recordTailFrameSec = 0.50

	// recordStopGrace 是收到停止请求后仍然继续收帧的宽限窗。
	//
	// 最后一个动作的绘制是异步的：eval 改完 DOM、fill 打完最后一个字符，CDP 命令就
	// 返回了，而对应的 screencastFrame 还要等合成器出下一帧。收到 stop 就立刻关连接的
	// 话，录屏会停在动作生效之前的画面上——而"这个动作生效了"恰恰是整段录屏要证明的
	// 东西，缺了它前面录的都白录。代价是 stop 慢半秒，而 stop 本来就要跑 ffmpeg。
	recordStopGrace = 500 * time.Millisecond

	// 临时目录前缀。启动清扫只删这个前缀的目录，见 cleanRecordTmp。
	// 带上组件名而不是光秃秃的 "rec-"：BROWSERD_RECORD_TMP 可以被配成 /tmp 这类共享
	// 目录，那里出现 rec-build-cache 之类同前缀的目录一点都不奇怪，删了就没了。
	recordTmpPrefix = "blade-browserd-rec-"
)

var (
	// 录屏输出必须落在沙盒内的用户家目录里。取 /root 而不是 /root/智能助手工作空间：
	// 会话的实际工作目录由 host 侧 DockerSandboxProvider._container_workspace_path()
	// 算出，项目会话的工作目录并不在默认的「智能助手工作空间」下面，写死那个子目录
	// 会让项目会话一次都录不了。/root 就是沙盒内这个用户的持久卷，用它作根既覆盖所有
	// 合法工作目录，又挡住 /etc、/usr、其他挂载点。
	//
	// 这道校验防的是手滑写错路径，不是防御智能体——它在沙盒里本来就有 root shell。
	recordRoot = envOr("BROWSERD_RECORD_ROOT", "/root")
	// 中间帧放容器 /tmp（容器可写层，storage_opt 管得住），不污染智能体的工作目录；
	// 最终文件才写到智能体给的路径。
	recordTmpRoot = envOr("BROWSERD_RECORD_TMP", "/tmp/blade-browserd-record")

	recordMaxDuration = envDuration("BROWSERD_RECORD_MAX", 10*time.Minute)
	recordIdleTimeout = envDuration("BROWSERD_RECORD_IDLE", 60*time.Second)
)

// frameMeta 是一帧的落盘位置、到达时刻与像素尺寸。
type frameMeta struct {
	path string
	at   time.Time
	w, h int
}

// recordResult 是一次录制的产出统计，stop 时返回给智能体。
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

// recorder 是一路进行中的录制。每个会话最多一个。
type recorder struct {
	session string
	path    string // 最终输出的绝对路径
	dir     string // 中间帧的临时目录
	started time.Time

	stop     chan struct{} // 关闭 = 请求停止
	finished chan struct{} // 关闭 = finalize 完成，result 可读
	stopOnce sync.Once     // Stop 幂等
	// ready 在**首次成功附着并发出 Page.startScreencast** 后关闭。RecordStart 要等它
	// 再返回成功：否则 start 返回后智能体的下一条命令可能在采集真正开始之前就执行完，
	// 第一个交互被漏录——而录屏存在的意义就是证明那些交互发生过。
	ready     chan struct{}
	readyOnce sync.Once
	// wake 是"前台标签变了，立刻重新评估"的推送信号（容量 1，非阻塞投递）。
	// 只靠每秒轮询的话：智能体切到新标签后，紧跟的 click/fill 几十毫秒就执行完了，
	// 而录制还挂在旧标签上——旧标签此刻已是后台、一帧都不出，于是恰好漏掉这次切换
	// 后的第一个交互，而那正是录屏本该证明的东西。
	wake chan struct{}

	// frames 是已落盘的全部帧，stop 时一次性编码。只有 run/streamFrom/finalize 那
	// 一个协程碰它，无需加锁。
	frames []frameMeta

	mu         sync.Mutex
	capturing  bool // false 表示已停止收帧、正在封盘；此时前端不应继续显示“正在录屏”
	lastFrame  time.Time
	frameCount int // 与 len(frames) 同步，供 RecordStatus 跨协程读
	reason     string
	result     recordResult
	err        error
}

var (
	recMu     sync.Mutex
	recActive = map[string]*recorder{} // session → 进行中的录制
)

// recordSessionKey 把空会话号归到匿名桶（本机调试用），避免所有匿名请求互相顶掉。
func recordSessionKey(session string) string {
	if session == "" {
		return "__anon__"
	}
	return session
}

// cleanRecordTmp 在进程启动时清掉**本组件自己建的**录屏临时目录。
//
// 进程被杀时那次录制的帧就永远留在盘上，新进程既不会去扫它们、也没法从中还原出
// 一段视频。与其让它们越积越多，不如启动时扫干净：进程刚起来时不可能有进行中的录制。
//
// 只删 recordTmpPrefix 前缀的子目录，不清空整个 BROWSERD_RECORD_TMP：那是个可配置
// 目录，有人把它设成 /tmp 就会连别人的数据一起删光。前缀本身也带上组件名，免得误伤
// 共享目录里同名风格的别家目录。只碰自己建的东西。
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

// resolveRecordPath 校验并规整智能体给的输出路径：绝对路径、落在 root 内、以 .mp4
// 结尾。相对路径由 chrome CLI 按智能体的 cwd 解析，browserd 是另一个进程、cwd 不同，
// 不能在这里解析。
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
	// 补 .mp4 必须在包含校验**之后**：反过来的话 root 本身会被补成 `<root>.mp4`，
	// 那是 root 的兄弟路径，校验就被绕过去了。产出的容器格式固定是 mp4，而平台按
	// 文件名推断 Content-Type，名字不对用户点开不是视频预览。不为一个后缀报错。
	if !strings.EqualFold(filepath.Ext(p), ".mp4") {
		p += ".mp4"
	}
	return p, nil
}

// underPath 报告 p 是否严格位于 dir 之下（p == dir 不算）。
func underPath(dir, p string) bool {
	sep := string(filepath.Separator)
	if dir == sep { // 根目录：拼出来会是 "//"，永远匹配不上任何正常路径
		return len(p) > 1 && strings.HasPrefix(p, sep)
	}
	return strings.HasPrefix(p, dir+sep)
}

// frameDurations 算出每帧在视频里占的时长（秒）：下一帧到达时刻 − 本帧到达时刻，
// 钳到 [recordMinFrameSec, recordMaxFrameSec]。上限就是空闲间隙截断。
// 最后一帧没有后继，用 recordTailFrameSec 让最终画面停留可见。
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

// videoSeconds 是这批**同尺寸**帧（= 一个编码分段）产出的播放时长。
func videoSeconds(frames []frameMeta) float64 {
	var total float64
	for _, d := range frameDurations(frames) {
		total += d
	}
	return total
}

// totalVideoSeconds 是整场录制的播放时长。
//
// 必须按 splitBySize 的分段各自算再相加，不能对整个帧列表算一次：编码是分段做的，
// 每段的末帧拿的是固定尾帧时长（0.5s），而在合并的列表里那一帧的时长是由下一帧的
// 到达时刻算出来的（可能只有 0.04s）。算错的方向是**少报**，每次尺寸变化最多差
// 0.46 秒。编码和上报共用这一个函数，避免"编码一套、上报另一套"再分叉。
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

// splitBySize 把帧按像素尺寸切成连续的若干段。concat demuxer 要求同一次输入里的帧
// 尺寸一致，而尺寸会变（chrome --device 切手机模式、跟随到视口不同的标签）。
// 绝大多数录制只有一段，多段才需要最后拼一次。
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

// outputSize 按原比例把首帧缩到最长边不超过 recordOutputMax。H.264 yuv420p 要求宽高
// 为偶数；向下取偶数最多改变一个像素，不会引入肉眼可见的比例变化。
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

// sameAspect 允许 JPEG/DPR 换算产生的一个像素取整误差，但不允许桌面/手机模式或面板
// 宽高比变化混进同一个 MP4。单个 MP4 只有一套画布；比例变了就应在异常帧写入前封盘。
func sameAspect(w1, h1, w2, h2 int) bool {
	if w1 <= 0 || h1 <= 0 || w2 <= 0 || h2 <= 0 {
		return false
	}
	a := float64(w1) / float64(h1)
	b := float64(w2) / float64(h2)
	return math.Abs(a-b)/a <= 0.002
}

// encodeFilter 只做高质量等比缩放和像素格式转换。这里故意不提供 pad/crop：录屏文件
// 只能包含真实页面画面，不能用黑边伪装成某个固定分辨率，也不能静默切掉页面内容。
func encodeFilter(outW, outH int) string {
	return fmt.Sprintf("scale=%d:%d:flags=lanczos,format=yuv420p", outW, outH)
}

// encodeFrames 把一批同尺寸的帧编码成一个 mp4。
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

// concatParts 把多个分段无损拼成一个文件（-c copy，不重编码）。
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

// encodeAll 把整场录制编码到 outPath。
//
// 先写目标同目录下的临时文件、成功后原子改名，绝不让 ffmpeg 直接写目标路径：编码
// 可能在打开目标文件之后才失败，那时 -y 已经把目标截断了，这条路径上原有的旧录屏
// 会被一个播不了的半截文件取代。临时文件与目标同目录，rename 是同文件系统内的原子操作。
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
	_ = tmp.Close() // ffmpeg 自己打开写；文件已由 O_EXCL 独占创建出来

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

// foreignTab 报告该标签是否**明确归别的会话所有**。
//
// 这是录制与其他会话之间唯一的边界，放在录制这一侧。前台标签是进程级共享的，写它的
// 地方有很多（chrome-cli 的每个动词、面板里点标签、地址栏导航、页面弹窗、孤儿收养），
// 逐个给它们加会话作用域是修不完的；在读的这一侧判一次，这一类问题就到此为止。
//
// 判据故意宽松：只排除"证明是别人的"，不要求"证明是自己的"。页面自己弹出的窗口在被
// adoptNewestOrphan 收养之前是无主的，匿名调试路径下所有标签也无主——把这些一起排掉
// 会让录屏恰好在最该录的时候停下，还会重新引出"归属登记晚于前置标记"那类时序问题。
func foreignTab(session, tabID string) bool {
	if session == "" || tabID == "" {
		return false
	}
	owner := tabOwners.ownerOf(tabID)
	return owner != "" && owner != session
}

// sessionRecordTarget 在**本会话自己的**标签里挑一个可录的，挑不出来返回空。
//
// 只在智能体给的 target 失效时用（它自己的"当前 tab"指针指向的标签被关了）。
// 前台那个若归本会话就用它；否则会话里只有一个标签时就是它。多个标签且前台不归自己
// 时返回空——**不确定就直说，不挑一个硬录**：录错页面比报错更糟，用户拿到的是一段
// 看起来正常、内容却不对的证据。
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

// startRecorder 建目录、起协程。调用方已持 recMu 并做完全部前置校验。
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

// run 是录制主循环：附着到前台标签收帧，前台变了/连接断了就重新附着，直到停止。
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
			// 前台标签被关了，或者前台此刻是**别的会话**的页面。等它回来；这段时间
			// 画面就停在最后一帧。留一段空白比录进别人的页面强——用户拿录屏是当证据
			// 用的，"看起来正常、内容却是别人的"比缺一段更糟。一直不回来由空闲上限收尾。
			if r.sleep(time.Second) {
				r.setReason("智能体主动停止")
				return
			}
			continue
		}
		r.streamFrom(tid)
	}
}

// shouldDetach 报告是否该断开当前连接、回主循环重挑目标。
//
// 两个条件，都必须在**流式过程中反复复查**，不能只在附着前判一次：
//
//   - 前台已经不是这个标签了；
//   - 这个标签期间被别的会话认领了。newTab 是先 markFront 再由 handler 登记归属的，
//     所以刚附着的那一刻它可能还无主（判据宽松，无主就录），随后才归了别人。此时前台
//     id 根本没变，只看"前台变没变"永远发现不了，会一路录着别人的页面直到下次切换。
func (r *recorder) shouldDetach(tid string) bool {
	front, _ := frontSnapshot()
	return front != tid || foreignTab(r.session, tid)
}

// sleep 等待指定时长，被停止唤醒时返回 true。
func (r *recorder) sleep(d time.Duration) bool {
	select {
	case <-r.stop:
		return true
	case <-time.After(d):
		return false
	}
}

// overLimit 检查兜底上限：录太久、太久没收到帧、或者这个会话被接管了。任一
// 命中就封盘，产出一个完整可播放的文件——智能体忘了 stop 也不会一直录下去。
//
// 接管这一条是刻意跟另外两条放在一起复用同一套机制，而不是让 ManualControlStart
// 主动推一个停止信号过来：之前是接管请求自己去调用停止逻辑，得额外加一把跨
// handler 的锁去防"录制刚好在检查和登记之间插进来"这类竞态（Codex review
// 两轮都栽在这上面），复杂度不小。这里改成主循环自己每秒（见 streamFrom 里
// 的 watcher ticker）顺手问一句"这个会话现在是不是被接管了"——用的是跟另外
// 两个上限完全一样的"定期轮询、命中就走 finalize 那条唯一收尾路径"模式，
// 天然自愈：不管 RecordStart 的检查和 manualControl.start() 谁先谁后，最多
// 一秒内录制自己就会发现并停下来，不需要额外的锁去保证严格的时序。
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

// streamFrom 附着到指定标签收帧，直到停止、前台切走或连接出错。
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
	defer trackCDPConn()() // 录屏占着的这条长连接不能被冻结节流算成"外部客户端在用"
	cdpConn := &cdp{ws: conn}
	cdpConn.send("Page.enable", nil)
	// 虚拟光标与点击涟漪：让观看录屏的人看出每次点击落在页面的哪个位置。
	// 必须在录制连接上自己注入一遍——它原本只在 StreamHandler 里注入（screencast.go），
	// 而录屏的整个意义就是"没人打开面板时也留下过程"，那条路径不会被走到。
	// cursorScript 自带 __bladeCur 幂等守卫，与镜像面板同时注入不会画两份。
	// addScriptToEvaluateOnNewDocument 覆盖后续导航，Runtime.evaluate 覆盖当前已加载页。
	cdpConn.send("Page.addScriptToEvaluateOnNewDocument", map[string]any{"source": cursorScript})
	cdpConn.send("Runtime.evaluate", map[string]any{"expression": cursorScript})
	// 用 sendID 拿到请求 id：ready 必须等 Chrome **确认**了这条命令（或第一帧真的到），
	// 不能在 send 返回时就关——cdp.send 是 fire-and-forget，既不看写错误也不等回包。
	screencastReqID := cdpConn.sendID("Page.startScreencast", map[string]any{
		"format": "jpeg", "quality": recordQuality,
		"maxWidth": recordCaptureMax, "maxHeight": recordCaptureMax,
		"everyNthFrame": recordEveryNth,
	})

	// 关连接是唤醒阻塞中的 ReadMessage 的唯一办法：停止、前台切走、超限三个信号
	// 都靠这个 watcher 落地。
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
				// 宽限窗内继续收帧，让最后一个动作的画面落进来，见 recordStopGrace。
				time.Sleep(recordStopGrace)
				_ = conn.Close()
				return
			case <-r.wake:
				// markFront 推来的信号：立刻跟过去，不等下一次 tick。轮询留着当兜底
				// （信号可能因为容量 1 被合并，归属变化也不发信号）。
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
		r.markReady() // 第一帧到了，采集确凿地开始了（比回包更强的证据）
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
		touchBusy() // 录制中算「在用」，别让 idleReaper 把 Chrome 回收掉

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

// markReady 宣告"采集确凿地开始了"。幂等；两个触发点：startScreencast 的 CDP 回包、
// 或第一帧到达（后者是更强的证据，先到哪个算哪个）。
func (r *recorder) markReady() {
	r.readyOnce.Do(func() { close(r.ready) })
}

// awaitReady 等到采集真的开始（或超时/提前结束）。
func (r *recorder) awaitReady(timeout time.Duration) bool {
	select {
	case <-r.ready:
		return true
	case <-r.finished: // 还没附着上就已经结束了
		return false
	case <-time.After(timeout):
		return false
	}
}

// finalize 封盘：编码 → 清临时目录。幂等由 run 只调一次保证；任何结束路径（主动
// stop、超限、进程退出）都汇到这里，保证已经录到的内容是一个完整可播放的视频。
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
	// 临时目录一律清掉。不保留"可恢复的帧"：没人会去手工拼一堆 jpg，真实动作就是重录。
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
		// 记下来供 recordingStatus()（chrome record status / 镜像 WS 心跳每秒
		// 一次 pong）投递——不管这次封盘是被接管、超限、还是主动 stop 触发的，
		// 只要失败了，agent 和用户都该知道，而不是只留在 browserd 自己的日志里
		// 没人看。finalize() 是所有停止路径唯一汇聚的出口（见函数顶部注释），
		// 在这里统一记，不用每个触发停止的入口各自记一遍。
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

// notifyFrontChanged 告诉进行中的录制「前台标签变了，立刻重新评估」。由 markFront
// 调用——那是 browserd 里唯一的前置写入点。非阻塞：槽满说明还有一次没被消费的通知，
// 合并即可。
//
// 这是"推"而不是"等"：不让 chrome-cli 阻塞等录制附着完成。切标签后 CDP 重连仍需几十
// 毫秒，所以极短的窗口依然存在——但它由重连本身的物理耗时决定，而不是一秒的轮询间隔。
// 要做到零窗口就得让每次跨标签操作都等录制握手，那会把一个旁路工具变成操作路径上的
// 依赖，不值得。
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

// sessionHasActiveRecording 报告**指定会话**是否有录制在进行。
//
// chrome-cli 用它判断"要不要把我操作的标签前置"，必须按会话问：报全局的话，A 在录屏
// 会让同容器里 B 的每条命令也去 activate —— 而 B 本来（无头、没人看）根本不会碰全局
// 前台。A 的录制跟的正是全局前台，于是会跟过去录进 B 的无关页面。
//
// 这只堵住"我这个 flag 造成的抢前台"。多会话同时录屏仍然会互相抢前台，那是屏幕录制
// 的物理限制（一台 Chrome 只有一个前台标签在渲染），不在这里解决。
func sessionHasActiveRecording(session string) bool {
	recMu.Lock()
	rec := recActive[recordSessionKey(session)]
	recMu.Unlock()
	return rec != nil && rec.isCapturing()
}

// hasActiveRecording 报告是否有录制在进行。idleReaper 据此不回收 Chrome——录制中
// 每收帧都会 touchBusy()，但页面静止时收不到帧，光靠 lastBusy 挡不住。
// chrome-cli 也据此把它操作的标签前置（录的就是前台标签，见文件头）。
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

// recordingStatus 是 REST 状态接口和镜像 WS 心跳的唯一录屏状态投影，确保主动停止、
// 自动超时和异常封盘在两个前端入口得到同样结果。
//
// 顺带带上"上一次异步封盘失败"的信号（见 withFinalizeError）：接管开始时体面
// 收尾录制是异步做的（human_control.go 的 ManualControlStart），失败原因原来
// 只存起来等下一次接管请求捎带上报，但用户如果已经退出接管，退出会停掉前端
// 心跳，再也没有请求能取这个错误了（Codex review 抓到的真实 bug）。这个函数
// 是镜像 WS 心跳（每秒一次 pong）和 chrome record status 共用的出口，不依赖
// 接管状态、不依赖任何特定心跳，可靠得多。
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
	// withFinalizeError：新录制可能是在上一段录制封盘失败、但还没人查过状态
	// 之前就开始的（比如镜像面板一直没戳一次 status/pong），那次失败会被
	// 一直攒着，等到这段新录制自己结束后才投递出来，看起来像是这段的、或者
	// 被这段新的错误覆盖掉（Codex review 抓到的真实 bug）。有录制在跑的分支
	// 也一起投递，不用等"没有录制在跑"才有机会报。
	return withFinalizeError(session, map[string]any{
		"recording":  true,
		"path":       rec.path,
		"elapsed_ms": time.Since(rec.started).Milliseconds(),
		"frames":     frames,
	})
}

// withFinalizeError 把这个会话上一次封盘失败的错误（如果有，不管是被接管、
// 超限还是主动 stop 触发的）带进状态里——只读不删。删除挪到 clearFinalizeError，
// 由调用方在确认真的投递成功之后再调：镜像 WS 心跳如果恰好在断线/重连期间
// 算出这个状态，writeJSON 可能失败，如果在这里就顺手删掉，这条错误会在没有
// 任何人真正看到的情况下永久消失，以后不管是重连回来的镜像还是 chrome
// record status 都再也报不出来了（Codex review 抓到的真实 bug）。
func withFinalizeError(session string, status map[string]any) map[string]any {
	recordingFinalizeErrMu.Lock()
	if errMsg, ok := recordingFinalizeErrors[session]; ok {
		status["finalize_error"] = errMsg
	}
	recordingFinalizeErrMu.Unlock()
	return status
}

// clearFinalizeError 在调用方确认 withFinalizeError 带出的错误已经成功投递
// 给客户端之后调用——报过一次就清掉，不重复骚扰；投递失败就不清，留给下一次
// （WS 心跳每秒一次，或者一次 chrome record status）重新尝试。
//
// delivered 必须是这次真正投递成功的那条错误文案（withFinalizeError 当时读到
// 的值），只有内存里当前这条还跟它一致才真的删——不能无条件删除：finalize()
// 会先把 recorder 从 recActive 摘掉再写错误，这个窗口足够让一段新录制立刻
// 开始又立刻失败，把 recordingFinalizeErrors[session] 覆盖成一条谁都还没
// 投递过的新错误；这时候上一次查询还在用旧错误走"确认投递成功"的收尾流程，
// 无条件删除会把这条更新的、还没人见过的错误一并吞掉（Codex review 抓到的
// 真实 bug）。
func clearFinalizeError(session, delivered string) {
	recordingFinalizeErrMu.Lock()
	if recordingFinalizeErrors[session] == delivered {
		delete(recordingFinalizeErrors, session)
	}
	recordingFinalizeErrMu.Unlock()
}

// stopAllRecordings 在 browserd 退出时封盘全部录制，不留半截无法播放的文件。
// 注意不要在持有 procMu 时调用：封盘要跑 ffmpeg，可能耗秒级。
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

// ---------------------------------------------------------------- REST

// RecordStart 开始录制。前置校验全部在这里做完并立即返回错误——不能先录一堆帧
// 最后才失败。
func RecordStart(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	session := r.URL.Query().Get("session")
	// 接管期间拒绝开始录制，且排在最前面：chrome-cli 的 record 动词走独立分发
	// 路径，不经过 require_no_human_control（见 chrome-cli 的 main() 对
	// verb=="record" 的特判），所以这里必须补一道独立校验；不然新录制会全程
	// 带着用户接管期间产生的画面，activateTab 还会把用户正在看的标签顶掉、
	// 抢到 agent 要录的那个标签上，比"录进无关内容"更糟。排在 ffmpeg 检查
	// 之前：都要因为接管而拒绝了，不用先花一次 exec.LookPath 的开销去查一个
	// 反正用不上的前置条件。
	//
	// 这里只查一次、不加锁：check 和登记之间那道"ManualControlStart 恰好插进来"
	// 的竞态曾经靠一把跨 handler 的锁解决（Codex review 两轮都栽在这上面），
	// 现在改成录制主循环自己每秒问一次"这个会话是不是被接管了"（见 overLimit）——
	// 就算这次检查真的输给了竞态、录制被登记上了，最多一秒内它自己就会发现并
	// 收尾，不需要额外的锁去保证严格的先后顺序，见 overLimit 的注释。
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

	if err := ensureChrome(); err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	// 录的是前台标签，所以"从哪个页面开始录"= 把智能体当前操作的那个标签前置。
	// 它给的指针失效时（那个标签被关了），在本会话自己的标签里挑，不看别的会话的前台。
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
	// 前置失败必须当场报错，不能吞掉：activateTab 只在成功时才 markFront，所以失败后
	// 前台仍是上一个标签。它多半也归本会话（foreignTab 只挡别人的），录制会安安稳稳
	// 附上去、awaitReady 也满足——start 报成功，录的却是另一个页面。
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

	// 「已在录吗」和「登记这一路」必须在同一段临界区里：分成两次的话，两个并发 start
	// 会双双通过前一次检查，后者把前者从表里顶掉——被顶掉的那路谁也停不了它，一直录到
	// 超时，最后还可能覆盖掉后者的输出文件。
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

	// 等采集真的开始再报成功：start 返回后紧跟的那条命令可能很快，采集还没开始就
	// 执行完的话第一个交互会被漏录。等不到就当场失败并清理。
	if !rec.awaitReady(5 * time.Second) {
		_, _ = rec.Stop("附着录制目标超时") // finalize 会清掉临时目录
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
			// 录屏可能已经自己结束了（无画面超时、到时长上限、浏览器服务重启）。
			// 不为此维护一份"上次结果"缓存：文件就在智能体自己指定的那个路径上，让它去
			// 看就行；缓存反而要处理"报告过没有""被新录制取代了没有"这些状态。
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

// errNoActiveRecording：stopRecordingForSession 在该会话没有进行中的录制时返回，
// 调用方（HTTP 路径）据此跟真正的停止失败区分开，映射成不同的响应。
var errNoActiveRecording = errors.New("没有进行中的录制")

// stopRecordingForSession 是 RecordStop 的核心逻辑抽出来的内部版本（不写 HTTP
// 响应），供 human_control.go 的 ManualControlStart 在接管开始时体面收尾录制用——
// 接管开始不是一次 REST 意义上的"停止录制"请求，只是顺带触发同一个效果。
// 该会话没有进行中的录制时不算错误，直接返回 errNoActiveRecording 让调用方
// 决定要不要在意（ManualControlStart 不在意：没有录屏就什么也不做）。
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
	// 不能像上一版那样先清后写：请求方在响应体写出去之前断开连接（关标签页/
	// curl 被杀/网络掉线）时，json.Encoder.Encode 会返回错误，但外层惯用的
	// writeData 把这个错误直接丢了——那种情况下这条错误其实没送到任何地方，
	// 却已经从内存里删掉了，跟 screencast.go 那次 WS 写失败是同一类问题
	// （Codex review 抓到的真实 bug：HTTP 响应一样存在"写失败但调用方无感知"
	// 的中间态，不是只有长连接才有）。这里不用 writeData，自己写一遍才能
	// 拿到 Encode 的真实返回值，确认写成功才清。
	w.Header().Set("Content-Type", "application/json")
	err := json.NewEncoder(w).Encode(map[string]any{"data": status})
	if err == nil && deliveredErr != "" {
		clearFinalizeError(session, deliveredErr)
	}
}
