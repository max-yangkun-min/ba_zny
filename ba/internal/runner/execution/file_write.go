package execution

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"google.golang.org/genproto/googleapis/rpc/errdetails"
	"google.golang.org/grpc"
	"google.golang.org/grpc/status"
	"io"
	"time"

	"github.com/blade-hq/blade-agent/daemonrpc"
)

func writeFileChunks(ctx context.Context, params daemonrpc.BeginFileWriteParams, content []byte, call func(context.Context, string, any) (json.RawMessage, error)) (err error) {
	if err := ctx.Err(); err != nil {
		return err
	}
	digest := sha256.Sum256(content)
	size := int64(len(content))
	params.Size = &size
	params.SHA256 = hex.EncodeToString(digest[:])
	if err := ctx.Err(); err != nil {
		return err
	}
	raw, err := call(ctx, daemonrpc.MethodBeginFileWrite, params)
	if err != nil {
		return err
	}
	var begin daemonrpc.BeginFileWriteResult
	if json.Unmarshal(raw, &begin) != nil || begin.WriteID == "" {
		return errors.New("invalid begin file write result")
	}
	defer func() {
		if err == nil {
			return
		}
		cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		raw, cleanupErr := call(cleanupCtx, daemonrpc.MethodAbortFileWrite, daemonrpc.WriteIDParams(begin))
		var reply daemonrpc.AbortFileWriteResult
		if cleanupErr == nil && (json.Unmarshal(raw, &reply) != nil || !reply.Aborted) {
			cleanupErr = errors.New("invalid abort file write result")
		}
		if cleanupErr != nil {
			err = errors.Join(err, fmt.Errorf("abort file write: %w", cleanupErr))
		}
	}()
	for offset := 0; offset < len(content); {
		if err := ctx.Err(); err != nil {
			return err
		}
		end := offset + min(fileChunkBytes, len(content)-offset)
		position := int64(offset)
		raw, err := call(ctx, daemonrpc.MethodWriteFileChunk, daemonrpc.FileWriteChunkParams{WriteID: begin.WriteID, Offset: &position, ContentBase64: base64.StdEncoding.EncodeToString(content[offset:end])})
		if err != nil {
			return err
		}
		var reply daemonrpc.WriteChunkResult
		if json.Unmarshal(raw, &reply) != nil || reply.NextOffset == nil || *reply.NextOffset != int64(end) {
			return errors.New("invalid file write chunk offset")
		}
		offset = end
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	raw, err = call(ctx, daemonrpc.MethodCommitFileWrite, daemonrpc.WriteIDParams(begin))
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return resultUnknown{err}
		}
		return err
	}
	var reply daemonrpc.CommitFileWriteResult
	if json.Unmarshal(raw, &reply) != nil || !reply.Written {
		return resultUnknown{errors.New("invalid commit file write result")}
	}
	return nil
}

// WriteSandboxFile is the shared FileService upload contract for runner writes
// and workspace uploads. Incomplete uploads cancel instead of half-closing;
// only the complete body may be admitted, and an uncertain commit is not retried.
func WriteSandboxFile(ctx context.Context, client bsspb.FileServiceClient, containerID, name, root string, body io.Reader, tags ...string) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	var stream grpc.ClientStreamingClient[bsspb.WriteFileChunk, bsspb.WriteFileResponse]
	var err error
	if root != "" {
		stream, err = client.WriteWorkspaceFile(ctx)
	} else {
		stream, err = client.WriteFile(ctx)
	}
	if err != nil {
		return err
	}
	buffer := make([]byte, fileChunkBytes)
	first := true
	var sent int64
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		n, readErr := body.Read(buffer)
		if n > 0 || first {
			chunk := &bsspb.WriteFileChunk{Data: buffer[:n]}
			if first {
				chunk.ContainerId, chunk.Path, chunk.WorkspaceRoot, chunk.Tags = containerID, name, root, tags
				first = false
			}
			if err := stream.Send(chunk); err != nil {
				return err
			}
			sent += int64(n)
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return readErr
		}
	}
	reply, err := stream.CloseAndRecv()
	if err != nil {
		// A status code alone may have been produced after commit, including by
		// stream authorization. Only explicit non-admission proves no write occurred.
		for _, detail := range status.Convert(err).Details() {
			if info, ok := detail.(*errdetails.ErrorInfo); ok && info.Domain == "blade.sandbox" && info.Reason == "FILE_WRITE_NOT_STARTED" {
				return err
			}
		}
		return errors.Join(ErrResultUnknown, err)
	}
	if reply.GetBytesWritten() != sent {
		return errors.Join(ErrResultUnknown, errors.New("sandbox service returned an inconsistent file write acknowledgement"))
	}
	return nil
}
