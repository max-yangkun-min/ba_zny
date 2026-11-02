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

	"github.com/blade-hq/blade-agent/daemonrpc"
)

const fileChunkBytes = 256 << 10

// FileStream retains one bounded chunk. Close cancels further reads and closes
// its bound BSS runtime stream. Size and SHA256 describe the complete source.
type FileStream struct {
	io.ReadCloser
	Size   int64
	SHA256 string
}

type fileChunkReply = daemonrpc.FileChunkResult

type fileChunkCall func(context.Context, daemonrpc.FileChunkParams) (json.RawMessage, error)

type fileStreamReader struct {
	ctx         context.Context
	cancel      context.CancelFunc
	release     func() error
	stopRelease func() bool
	call        fileChunkCall
	path        string
	offset      int64
	size        int64
	modified    string
	checksum    string
	digest      hash.Hash
	buffer      []byte
	err         error
}

func openFileStream(ctx context.Context, path string, call fileChunkCall, release func() error) (*FileStream, error) {
	ctx, cancel := context.WithTimeout(ctx, 120*time.Second)
	r := &fileStreamReader{ctx: ctx, cancel: cancel, call: call, path: path, digest: sha256.New(), release: release}
	if release != nil {
		r.stopRelease = context.AfterFunc(ctx, func() { _ = release() })
	}
	if err := r.next(); err != nil {
		_ = r.Close()
		return nil, err
	}
	return &FileStream{ReadCloser: r, Size: r.size, SHA256: r.checksum}, nil
}

func (r *fileStreamReader) next() error {
	if err := r.ctx.Err(); err != nil {
		return err
	}
	offset := r.offset
	params := daemonrpc.FileChunkParams{Path: r.path, Offset: &offset, Length: fileChunkBytes, AgentAccess: true}
	if r.offset > 0 {
		params.TotalSize, params.ModifiedNS = &r.size, r.modified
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
	if r.stopRelease != nil {
		r.stopRelease()
	}
	if r.release != nil {
		return r.release()
	}
	return nil
}
