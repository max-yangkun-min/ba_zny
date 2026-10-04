package execution

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/blade-hq/blade-agent/daemonrpc"
)

func (s *sandbox) writeFile(ctx context.Context, params daemonrpc.BeginFileWriteParams, content []byte) error {
	return writeFileChunks(ctx, params, content, func(ctx context.Context, method string, params any) (json.RawMessage, error) {
		return s.client.Call(ctx, "write-"+newID(), method, params, nil)
	})
}

func (d *desktop) writeFile(ctx context.Context, params daemonrpc.BeginFileWriteParams, content []byte) error {
	return writeFileChunks(ctx, params, content, func(ctx context.Context, method string, params any) (json.RawMessage, error) {
		return d.call(ctx, method, params, 120*time.Second)
	})
}

// All runner writes use this bounded transport, including empty and small files.
// Only commit mutates the target; abort removes staging and never rolls it back.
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
		raw, cleanupErr := call(cleanupCtx, daemonrpc.MethodAbortFileWrite, daemonrpc.WriteIDParams{WriteID: begin.WriteID})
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
	// Never retry commit: a lost response can mean the target was already written.
	raw, err = call(ctx, daemonrpc.MethodCommitFileWrite, daemonrpc.WriteIDParams{WriteID: begin.WriteID})
	if err != nil {
		// Cancellation stops waiting, not an admitted local filesystem write.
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
