package execution

import (
	"context"
	"encoding/json"
	"errors"
	pb "github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/daemonrpc"
	"google.golang.org/protobuf/reflect/protoreflect"
)

// JSON is confined to existing test fixture descriptions, never the gRPC wire.
type Frame = daemonrpc.TCPFrame[json.RawMessage]

func fixtureResult(method string, raw json.RawMessage) (*pb.RuntimeResult, error) {
	result := &pb.RuntimeResult{}
	field := result.ProtoReflect().Descriptor().Fields().ByName(protoreflect.Name(method))
	if field == nil {
		return nil, errors.New("unknown fixture method")
	}
	m := result.ProtoReflect().NewField(field).Message()
	if method == "ping" && len(raw) > 0 && raw[0] == '"' {
		var status string
		if err := json.Unmarshal(raw, &status); err != nil {
			return nil, err
		}
		raw, _ = json.Marshal(map[string]string{"status": status})
	}
	if method == "execute_command" && len(raw) > 0 && raw[0] == '"' {
		var output string
		if err := json.Unmarshal(raw, &output); err != nil {
			return nil, err
		}
		raw, _ = json.Marshal(map[string]any{"output": output, "exit_code": 0})
	}
	if method == "read_file" || method == "read_file_chunk" {
		var object map[string]json.RawMessage
		if err := json.Unmarshal(raw, &object); err != nil {
			return nil, err
		}
		if data, ok := object["content_base64"]; ok {
			object["data"] = data
			delete(object, "content_base64")
		}
		raw, _ = json.Marshal(object)
	}
	if err := json.Unmarshal(raw, m.Interface()); err != nil {
		return nil, err
	}
	result.ProtoReflect().Set(field, protoreflect.ValueOfMessage(m))
	return result, nil
}
func fixtureParams(call *pb.RuntimeCall) (string, any, error) {
	m := call.ProtoReflect()
	field := m.WhichOneof(m.Descriptor().Oneofs().ByName("operation"))
	if field == nil {
		return "", nil, errors.New("missing typed call")
	}
	raw, err := json.Marshal(m.Get(field).Message().Interface())
	if err != nil {
		return "", nil, err
	}
	var params map[string]any
	if err = json.Unmarshal(raw, &params); err != nil {
		return "", nil, err
	}
	method := string(field.Name())
	if method == "write_file_chunk" {
		params["content_base64"] = params["data"]
		delete(params, "data")
	}
	return method, params, nil
}
func writeLegacyFileChunks(ctx context.Context, params daemonrpc.BeginFileWriteParams, data []byte, call func(context.Context, string, any) (json.RawMessage, error)) error {
	return writeFileChunks(ctx, params, data, func(ctx context.Context, method string, params any) (*pb.RuntimeResult, error) {
		raw, err := call(ctx, method, params)
		if err != nil {
			return nil, err
		}
		result, err := fixtureResult(method, raw)
		if err != nil && method == "commit_file_write" {
			err = resultUnknown{err}
		}
		return result, err
	})
}
