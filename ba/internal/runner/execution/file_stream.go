package execution

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"hash"
	"io"
	"time"
)

const fileChunkBytes = 256 << 10

// FileStream owns only a bounded local buffer. Closing it cancels further RPCs;
// there is no remote handle to release. Size and SHA256 describe the full source.
type FileStream struct {
	io.ReadCloser
	Size   int64
	SHA256 string
}

type fileChunkReply struct {
	Offset     *int64  `json:"offset"`
	TotalSize  *int64  `json:"total_size"`
	ModifiedNS string  `json:"modified_ns"`
	Content    *string `json:"content_base64"`
	SHA256     string  `json:"sha256"`
}

type fileChunkCall func(context.Context, map[string]any) (json.RawMessage, error)

type fileStreamReader struct {
	ctx      context.Context
	cancel   context.CancelFunc
	call     fileChunkCall
	path     string
	offset   int64
	size     int64
	modified string
	checksum string
	digest   hash.Hash
	buffer   []byte
	err      error
}

func openFileStream(ctx context.Context, path string, call fileChunkCall) (*FileStream, error) {
	ctx, cancel := context.WithTimeout(ctx, 120*time.Second)
	r := &fileStreamReader{ctx: ctx, cancel: cancel, call: call, path: path, digest: sha256.New()}
	if err := r.next(); err != nil {
		cancel()
		return nil, err
	}
	return &FileStream{ReadCloser: r, Size: r.size, SHA256: r.checksum}, nil
}

func (r *fileStreamReader) next() error {
	if err := r.ctx.Err(); err != nil {
		return err
	}
	params := map[string]any{"path": r.path, "offset": r.offset, "length": fileChunkBytes, "agent_access": true}
	if r.offset > 0 {
		params["total_size"], params["modified_ns"] = r.size, r.modified
	}
	raw, err := r.call(r.ctx, params)
	if err != nil {
		return err
	}
	var reply fileChunkReply
	if json.Unmarshal(raw, &reply) != nil || reply.Offset == nil || reply.TotalSize == nil || reply.Content == nil ||
		*reply.Offset != r.offset || *reply.TotalSize < r.offset || reply.ModifiedNS == "" ||
		len(*reply.Content) > base64.StdEncoding.EncodedLen(fileChunkBytes) {
		return errors.New("invalid file chunk response")
	}
	if r.offset == 0 {
		digest, err := hex.DecodeString(reply.SHA256)
		if err != nil || len(digest) != sha256.Size {
			return errors.New("missing file checksum")
		}
		r.size, r.modified, r.checksum = *reply.TotalSize, reply.ModifiedNS, hex.EncodeToString(digest)
	} else if *reply.TotalSize != r.size || reply.ModifiedNS != r.modified {
		return errors.New("file changed during read")
	}
	data, err := base64.StdEncoding.Strict().DecodeString(*reply.Content)
	if err != nil || int64(len(data)) != min(int64(fileChunkBytes), r.size-r.offset) {
		return errors.New("invalid or incomplete file chunk")
	}
	r.offset += int64(len(data))
	_, _ = r.digest.Write(data)
	if r.offset == r.size && hex.EncodeToString(r.digest.Sum(nil)) != r.checksum {
		return errors.New("file changed during read: checksum mismatch")
	}
	r.buffer = data
	return nil
}

func (r *fileStreamReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	if r.err != nil {
		return 0, r.err
	}
	if len(p) == 0 {
		return 0, nil
	}
	if len(r.buffer) == 0 {
		if r.offset == r.size {
			return 0, io.EOF
		}
		if r.err = r.next(); r.err != nil {
			return 0, r.err
		}
	}
	n := copy(p, r.buffer)
	r.buffer = r.buffer[n:]
	return n, nil
}

func (r *fileStreamReader) Close() error {
	r.cancel()
	return nil
}

func (s *sandbox) ReadFileStream(ctx context.Context, path string) (*FileStream, error) {
	return openFileStream(ctx, path, func(ctx context.Context, params map[string]any) (json.RawMessage, error) {
		return s.client.Call(ctx, "read-chunk-"+newID(), "read_file_chunk", params, nil)
	})
}

func (d *desktop) ReadFileStream(ctx context.Context, path string) (*FileStream, error) {
	return openFileStream(ctx, path, func(ctx context.Context, params map[string]any) (json.RawMessage, error) {
		return d.call(ctx, "read_file_chunk", params, 120*time.Second)
	})
}
