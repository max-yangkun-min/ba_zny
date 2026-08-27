package cmd

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

// push/pull 走独立的 HTTP 通道分块传输，不经 daemon 的控制连接——那条 WebSocket
// 是共享的，大消息会把心跳一起堵住，而且 base64 + 帧上限把单文件卡在 12 MB。
// 这条通道上限 2 GB，断了能从已提交处续传。

const (
	transferPollInterval = 700 * time.Millisecond
	transferPollTimeout  = 6 * time.Hour
	// 下载 2 GB 要多久取决于链路，给足余量。共享客户端的 30 秒超时把读响应体
	// 也算在内，用它下载大文件必然中断。
	transferDownloadTimeout = 6 * time.Hour
	transferMaxAttempts     = 5
	transferRetryBase       = 500 * time.Millisecond
	// 老 daemon 不认新 RPC 时服务端回的信号，据此回落到 base64 单文件通道。
	transferUpgradeCode = "daemon_upgrade_required"
	// base64 通道的读上限，回落时用它判断还够不够。
	legacyMaxBytes = 12 * 1024 * 1024
)

type transferState struct {
	ID         string `json:"id"`
	Direction  string `json:"direction"`
	RemotePath string `json:"remote_path"`
	Size       int64  `json:"size"`
	Received   int64  `json:"received"`
	State      string `json:"state"`
	Error      string `json:"error,omitempty"`
	ChunkSize  int64  `json:"chunk_size"`
}

func newRemotePushCmd() *cobra.Command {
	var session string
	c := &cobra.Command{
		Use:   "push <电脑> <本地文件> <远程路径>",
		Short: "把本地文件传到某台电脑",
		Long: `把会话工作区里的一个文件传到指定电脑，上限 2 GB，断了会从断点继续。

只传单个文件。要搬整个目录，先在本地打包成一个文件再传。`,
		Args:          cobra.ExactArgs(3),
		SilenceUsage:  true,
		SilenceErrors: true,
		RunE: func(cmd *cobra.Command, args []string) error {
			return runPush(cmd, session, args[0], args[1], args[2])
		},
	}
	addComputerSessionFlag(c, &session)
	return c
}

func newRemotePullCmd() *cobra.Command {
	var session string
	c := &cobra.Command{
		Use:   "pull <电脑> <远程路径> <本地文件>",
		Short: "把某台电脑上的文件取回本地",
		Long: `把指定电脑上的一个文件取回会话工作区，上限 2 GB，断了会从断点继续。

只传单个文件。要取整个目录，先在那台电脑上 exec 打包成一个文件再取。`,
		Args:          cobra.ExactArgs(3),
		SilenceUsage:  true,
		SilenceErrors: true,
		RunE: func(cmd *cobra.Command, args []string) error {
			return runPull(cmd, session, args[0], args[1], args[2])
		},
	}
	addComputerSessionFlag(c, &session)
	return c
}

func runPush(cmd *cobra.Command, session, computerRef, localPath, remotePath string) error {
	sid, err := computerSessionID(session)
	if err != nil {
		return err
	}
	api, err := newClient()
	if err != nil {
		return err
	}
	info, err := os.Stat(localPath)
	if err != nil {
		return client.NewInputError("读不到本地文件：%v", err)
	}
	if info.IsDir() {
		return client.NewInputError(
			"%s 是目录。push 只传单个文件，先打包成一个文件再传", localPath)
	}
	digest, err := fileSHA256(localPath)
	if err != nil {
		return client.NewInputError("算校验和失败：%v", err)
	}

	base := computersPath(sid, computerRef, "transfers")
	var created transferState
	createErr := api.Post(base, map[string]any{
		"direction":   "push",
		"remote_path": remotePath,
		"size":        info.Size(),
		"sha256":      digest,
	}, &created)
	if createErr != nil {
		if fallback := legacyFallback(createErr, info.Size()); fallback != nil {
			return fallback
		}
		return createErr
	}

	if err := uploadChunks(api, base, created, localPath); err != nil {
		return err
	}
	var committed transferState
	if err := api.Post(base+"/"+created.ID+"/commit", nil, &committed); err != nil {
		return err
	}
	final, err := waitForTransfer(api, base, created.ID, "done")
	if err != nil {
		return err
	}
	return format.Render(cmd.OutOrStdout(), currentFormatOptions(), final,
		renderTransferDone("已传到", remotePath, info.Size()))
}

func runPull(cmd *cobra.Command, session, computerRef, remotePath, localPath string) error {
	sid, err := computerSessionID(session)
	if err != nil {
		return err
	}
	api, err := newClient()
	if err != nil {
		return err
	}

	base := computersPath(sid, computerRef, "transfers")
	var created transferState
	createErr := api.Post(base, map[string]any{
		"direction":   "pull",
		"remote_path": remotePath,
	}, &created)
	if createErr != nil {
		if fallback := legacyFallback(createErr, 0); fallback != nil {
			return fallback
		}
		return createErr
	}

	ready, err := waitForTransfer(api, base, created.ID, "ready")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(localPath), 0o755); err != nil {
		return client.NewInputError("建本地目录失败：%v", err)
	}
	// 先落到临时文件再改名：中途失败不会留下半个文件冒充成功。
	// 名字带 transfer id：两个 pull 写同一个本地路径时，共用同名临时文件会互相
	// 覆盖，一个 rename 之后另一个还在写已改名的 inode。
	temp := fmt.Sprintf("%s.%s.blade-partial", localPath, created.ID)
	if err := downloadInChunks(api, base, created, temp); err != nil {
		os.Remove(temp)
		return err
	}
	if err := os.Rename(temp, localPath); err != nil {
		os.Remove(temp)
		return client.NewInputError("落盘失败：%v", err)
	}
	_ = api.Delete(base+"/"+created.ID, nil)

	return format.Render(cmd.OutOrStdout(), currentFormatOptions(), ready,
		renderTransferDone("已取回", localPath, ready.Size))
}

// uploadChunks 按服务端确认的 received 续传，而不是自己记进度——
// 断线重来时服务端那边才是权威。
func uploadChunks(
	api *client.Client, base string, created transferState, localPath string,
) error {
	file, err := os.Open(localPath)
	if err != nil {
		return client.NewInputError("读本地文件失败：%v", err)
	}
	defer file.Close()

	chunk := created.ChunkSize
	if chunk <= 0 {
		chunk = 8 * 1024 * 1024
	}
	buf := make([]byte, chunk)
	offset := created.Received
	for {
		n, readErr := file.ReadAt(buf, offset)
		if n > 0 {
			committed, err := putChunkWithRetry(api, base, created.ID, offset, buf[:n])
			if err != nil {
				return err
			}
			offset = committed
		}
		if readErr == io.EOF {
			return nil
		}
		if readErr != nil && n == 0 {
			return client.NewInputError("读本地文件失败：%v", readErr)
		}
	}
}

// putChunkWithRetry 传一块并返回服务端确认的已提交位置。
//
// 没有这层重试的话，一次网络抖动或者 5xx 就让整个命令失败、transfer id 丢掉，
// 重跑从 0 开始——2 GB 传到 99% 断一下就得全部重来，"可续传"只是句空话。
// 重试之前先问服务端收到哪儿了：上一次可能已经写进去了，只是应答没回来。
func putChunkWithRetry(
	api *client.Client, base, transferID string, offset int64, chunk []byte,
) (int64, error) {
	var lastErr error
	for attempt := 0; attempt < transferMaxAttempts; attempt++ {
		if attempt > 0 {
			time.Sleep(transferRetryBase * time.Duration(1<<uint(attempt-1)))
			var state transferState
			if err := api.Get(base+"/"+transferID, nil, &state); err == nil {
				if state.Received >= offset+int64(len(chunk)) {
					return state.Received, nil
				}
				if state.Received != offset {
					return state.Received, client.NewServerError(
						"续传点漂移：服务端在 %d，本地在 %d", state.Received, offset)
				}
			}
		}
		var state transferState
		path := fmt.Sprintf("%s/%s/chunk?offset=%d", base, transferID, offset)
		err := api.PutRaw(path, chunk, &state)
		if err == nil {
			return state.Received, nil
		}
		lastErr = err
		// 4xx 是业务性拒绝（票据、位置、超限），重试没有意义。
		if typed := client.AsTypedError(err); typed != nil && typed.Kind == client.ErrInput {
			return offset, err
		}
	}
	return offset, lastErr
}

// downloadInChunks 分块取回内容，每块独立重试。
//
// 整文件一把流式拿的话，连接一断就得从头再来——而 pull 的最后一腿断掉后重跑
// 会新建传输，让远程电脑把文件从头再传一遍。分块之后断点就在本地文件的大小上。
func downloadInChunks(
	api *client.Client, base string, created transferState, temp string,
) error {
	chunk := created.ChunkSize
	if chunk <= 0 {
		chunk = 8 * 1024 * 1024
	}
	handle, err := os.OpenFile(temp, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return client.NewInputError("建本地文件失败：%v", err)
	}
	defer handle.Close()

	// 已经落盘多少就是本地的断点。
	var offset int64
	if info, statErr := handle.Stat(); statErr == nil {
		offset = info.Size()
	}

	for offset < created.Size {
		data, fetchErr := fetchChunkWithRetry(api, base, created.ID, offset, chunk)
		if fetchErr != nil {
			return fetchErr
		}
		if len(data) == 0 {
			return client.NewServerError(
				"服务端在 %d 处返回空内容，文件不完整", offset)
		}
		if _, writeErr := handle.Write(data); writeErr != nil {
			return client.NewInputError("写本地文件失败：%v", writeErr)
		}
		offset += int64(len(data))
	}
	return handle.Sync()
}

func fetchChunkWithRetry(
	api *client.Client, base, transferID string, offset int64, length int64,
) ([]byte, error) {
	path := fmt.Sprintf("%s/%s/content?offset=%d&length=%d",
		base, transferID, offset, length)
	var lastErr error
	for attempt := 0; attempt < transferMaxAttempts; attempt++ {
		if attempt > 0 {
			time.Sleep(transferRetryBase * time.Duration(1<<uint(attempt-1)))
		}
		var buf bytes.Buffer
		err := api.GetToWriterSlow(path, nil, &buf, transferDownloadTimeout)
		if err == nil {
			return buf.Bytes(), nil
		}
		lastErr = err
		// 4xx 是业务性拒绝，重试没有意义。
		if typed := client.AsTypedError(err); typed != nil && typed.Kind == client.ErrInput {
			return nil, err
		}
	}
	return nil, lastErr
}

func waitForTransfer(
	api *client.Client, base, transferID, want string,
) (transferState, error) {
	deadline := time.Now().Add(transferPollTimeout)
	for time.Now().Before(deadline) {
		var state transferState
		if err := api.Get(base+"/"+transferID, nil, &state); err != nil {
			return state, err
		}
		switch state.State {
		case want:
			return state, nil
		case "failed":
			return state, client.NewServerError("传输失败：%s", state.Error)
		}
		time.Sleep(transferPollInterval)
	}
	return transferState{}, client.NewTimeoutError("等待传输完成超时")
}

// legacyFallback 把"daemon 版本过低"翻译成一句能照做的话。
// 小文件还能走旧的 base64 通道，大文件只能升级。
func legacyFallback(err error, size int64) error {
	typed := client.AsTypedError(err)
	if typed == nil || !strings.Contains(typed.Message, transferUpgradeCode) {
		return nil
	}
	if size > 0 && size <= legacyMaxBytes {
		return client.NewInputError(
			"这台电脑的 daemon 版本过低，还不支持大文件传输。"+
				"这个文件只有 %d MB，可以先用 blade remote-computer write 传；"+
				"要传更大的文件请升级那台电脑上的 daemon", size/(1024*1024))
	}
	return client.NewInputError(
		"这台电脑的 daemon 版本过低，不支持大文件传输，请先升级那台电脑上的 daemon")
}

func renderTransferDone(verb, path string, size int64) func(any) string {
	return func(any) string {
		return fmt.Sprintf("%s %s（%s）\n", verb, terminalSafe(path), humanSize(size))
	}
}

func humanSize(size int64) string {
	switch {
	case size >= 1024*1024*1024:
		return fmt.Sprintf("%.1f GB", float64(size)/(1024*1024*1024))
	case size >= 1024*1024:
		return fmt.Sprintf("%.1f MB", float64(size)/(1024*1024))
	case size >= 1024:
		return fmt.Sprintf("%.1f KB", float64(size)/1024)
	default:
		return fmt.Sprintf("%d 字节", size)
	}
}

func fileSHA256(path string) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	digest := sha256.New()
	if _, err := io.Copy(digest, file); err != nil {
		return "", err
	}
	return hex.EncodeToString(digest.Sum(nil)), nil
}
