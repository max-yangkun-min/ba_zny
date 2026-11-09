package execution

import (
	"encoding/base64"
	pb "github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/daemonrpc"
	"google.golang.org/protobuf/proto"
	"math"
)

func runtimeRequest(id, method string, params any) (*pb.RuntimeCall, error) {
	call := &pb.RuntimeCall{RequestId: id}
	if id == "" || len(id) > 128 {
		return nil, runtimeCallRejected{message: "invalid runtime request ID"}
	}
	switch method {
	case "ping":
		if params != nil {
			return nil, runtimeCallRejected{message: "ping has no parameters"}
		}
		call.Operation = &pb.RuntimeCall_Ping{Ping: &pb.RuntimePingRequest{}}
	case "prepare_execution":
		p, ok := params.(daemonrpc.ExecutionIDParams)
		if !ok {
			return nil, runtimeCallRejected{message: "invalid typed prepare_execution parameters"}
		}
		call.Operation = &pb.RuntimeCall_PrepareExecution{PrepareExecution: &pb.RuntimeExecutionRequest{ExecutionId: p.ExecutionID}}
	case "cancel_execution":
		p, ok := params.(daemonrpc.ExecutionIDParams)
		if !ok {
			return nil, runtimeCallRejected{message: "invalid typed cancel_execution parameters"}
		}
		call.Operation = &pb.RuntimeCall_CancelExecution{CancelExecution: &pb.RuntimeExecutionRequest{ExecutionId: p.ExecutionID}}
	case "execute_command":
		p, ok := params.(daemonrpc.ExecuteCommandParams)
		if !ok {
			return nil, runtimeCallRejected{message: "invalid typed execute_command parameters"}
		}
		if p.MaxOutputBytes < 0 || p.MaxOutputBytes > math.MaxInt32 {
			return nil, runtimeCallRejected{message: "invalid output budget"}
		}
		call.Operation = &pb.RuntimeCall_ExecuteCommand{ExecuteCommand: &pb.RuntimeExecuteRequest{AgentAccess: p.AgentAccess, Command: p.Command, Cwd: p.Cwd, Env: p.Env, ExecutionId: p.ExecutionID, MaxOutputBytes: int32(p.MaxOutputBytes), TimeoutSec: p.TimeoutSec}}
	case "read_file":
		p, ok := params.(daemonrpc.ReadFileParams)
		if !ok {
			return nil, runtimeCallRejected{message: "invalid typed read_file parameters"}
		}
		call.Operation = &pb.RuntimeCall_ReadFile{ReadFile: &pb.RuntimeReadFileRequest{AgentAccess: p.AgentAccess, MaxBytes: p.MaxBytes, Path: p.Path, Root: p.Root}}
	case "read_text":
		p, ok := params.(daemonrpc.TextReadParams)
		if !ok {
			return nil, runtimeCallRejected{message: "invalid typed read_text parameters"}
		}
		call.Operation = &pb.RuntimeCall_ReadText{ReadText: &pb.RuntimeReadTextRequest{AgentAccess: p.AgentAccess, Limit: int64(p.Limit), Offset: int64(p.Offset), Path: p.Path, Root: p.Root}}
	case "read_file_chunk":
		p, ok := params.(daemonrpc.FileChunkParams)
		if !ok {
			return nil, runtimeCallRejected{message: "invalid typed read_file_chunk parameters"}
		}
		call.Operation = &pb.RuntimeCall_ReadFileChunk{ReadFileChunk: &pb.RuntimeReadChunkRequest{AgentAccess: p.AgentAccess, Length: int64(p.Length), ModifiedNs: p.ModifiedNS, Offset: p.Offset, Path: p.Path, Root: p.Root, TotalSize: p.TotalSize}}
	case "list_dir":
		p, ok := params.(daemonrpc.PathParams)
		if !ok {
			return nil, runtimeCallRejected{message: "invalid typed list_dir parameters"}
		}
		call.Operation = &pb.RuntimeCall_ListDir{ListDir: &pb.RuntimePathRequest{AgentAccess: p.AgentAccess, Path: p.Path, Root: p.Root}}
	case "path_info":
		p, ok := params.(daemonrpc.PathParams)
		if !ok {
			return nil, runtimeCallRejected{message: "invalid typed path_info parameters"}
		}
		call.Operation = &pb.RuntimeCall_PathInfo{PathInfo: &pb.RuntimePathRequest{AgentAccess: p.AgentAccess, Path: p.Path, Root: p.Root}}
	case "begin_file_write":
		p, ok := params.(daemonrpc.BeginFileWriteParams)
		if !ok {
			return nil, runtimeCallRejected{message: "invalid typed begin_file_write parameters"}
		}
		call.Operation = &pb.RuntimeCall_BeginFileWrite{BeginFileWrite: &pb.RuntimeBeginWriteRequest{AgentAccess: p.AgentAccess, Path: p.Path, Root: p.Root, Sha256: p.SHA256, Size: p.Size, Tags: p.Tags}}
	case "commit_file_write":
		p, ok := params.(daemonrpc.WriteIDParams)
		if !ok {
			return nil, runtimeCallRejected{message: "invalid typed commit_file_write parameters"}
		}
		call.Operation = &pb.RuntimeCall_CommitFileWrite{CommitFileWrite: &pb.RuntimeWriteIDRequest{WriteId: p.WriteID}}
	case "abort_file_write":
		p, ok := params.(daemonrpc.WriteIDParams)
		if !ok {
			return nil, runtimeCallRejected{message: "invalid typed abort_file_write parameters"}
		}
		call.Operation = &pb.RuntimeCall_AbortFileWrite{AbortFileWrite: &pb.RuntimeWriteIDRequest{WriteId: p.WriteID}}
	case "mcp_stdio_open":
		p, ok := params.(daemonrpc.MCPOpenParams)
		if !ok {
			return nil, runtimeCallRejected{message: "invalid typed mcp_stdio_open parameters"}
		}
		call.Operation = &pb.RuntimeCall_McpStdioOpen{McpStdioOpen: &pb.RuntimeMCPOpenRequest{Archive: p.Archive, PackageRoot: p.PackageRoot, Id: p.ID, Command: p.Command, Args: p.Args, DataDir: p.DataDir, Cwd: p.CWD, Env: p.Env}}
	case "mcp_stdio_close":
		p, ok := params.(daemonrpc.MCPWriteParams)
		if !ok {
			return nil, runtimeCallRejected{message: "invalid typed mcp_stdio_close parameters"}
		}
		call.Operation = &pb.RuntimeCall_McpStdioClose{McpStdioClose: &pb.RuntimeMCPIDRequest{Id: p.ID}}
	case "write_file_chunk":
		p, ok := params.(daemonrpc.FileWriteChunkParams)
		if !ok {
			return nil, runtimeCallRejected{message: "invalid write parameters"}
		}
		data, err := base64.StdEncoding.Strict().DecodeString(p.ContentBase64)
		if err != nil || len(data) > 512<<10 {
			return nil, runtimeCallRejected{message: "invalid file content"}
		}
		call.Operation = &pb.RuntimeCall_WriteFileChunk{WriteFileChunk: &pb.RuntimeWriteChunkRequest{Data: data, Offset: p.Offset, WriteId: p.WriteID}}
	case "mcp_stdio_write":
		p, ok := params.(daemonrpc.MCPWriteParams)
		if !ok {
			return nil, runtimeCallRejected{message: "invalid stdio parameters"}
		}
		data, err := base64.StdEncoding.Strict().DecodeString(p.Data)
		if err != nil || len(data) > 512<<10 {
			return nil, runtimeCallRejected{message: "invalid stdio content"}
		}
		call.Operation = &pb.RuntimeCall_McpStdioWrite{McpStdioWrite: &pb.RuntimeMCPWriteRequest{Id: p.ID, Data: data}}
	default:
		return nil, runtimeCallRejected{message: "unsupported runtime method"}
	}
	if proto.Size(call) > runtimeMaxParams {
		return nil, runtimeCallRejected{message: "runtime parameter budget exceeded"}
	}
	return call, nil
}
func runtimeResultMethod(result *pb.RuntimeResult) string {
	if result == nil {
		return ""
	}
	m := result.ProtoReflect()
	field := m.WhichOneof(m.Descriptor().Oneofs().ByName("operation"))
	if field == nil || !m.Get(field).Message().IsValid() {
		return ""
	}
	return string(field.Name())
}
