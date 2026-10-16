package daemon

import (
	"bufio"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"strings"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/daemonrpc"
)

const (
	maxTCPRequestBytes = 1 << 20
	tcpWriteTimeout = 30 * time.Second
)

type tcpRequest = daemonrpc.TCPRequest[json.RawMessage]

type tcpFrame = daemonrpc.TCPFrame[any]

func (s *Server) handleTCPConn(conn net.Conn, token string) {
	s.handleTCPConnWithWriteTimeout(conn, token, tcpWriteTimeout)
}

func (s *Server) handleTCPConnWithWriteTimeout(conn net.Conn, token string, writeTimeout time.Duration) {
	owner := &fileWriteOwner{}
	mcpOwner := &mcpStdioOwner{}
	scanner := bufio.NewScanner(conn)
	scanner.Buffer(make([]byte, 4096), maxTCPRequestBytes)
	var writeMu sync.Mutex
	var pendingMu sync.Mutex
	pending := make(map[string]string)
	prepared := make(map[string]struct{})
	closed := false
	var closeOnce sync.Once
	closeConnection := func() {
		closeOnce.Do(func() {
			pendingMu.Lock()
			closed = true
			executions := make(map[string]bool)
			for _, id := range pending {
				if id != "" {
					executions[id] = true
				}
			}
			for id := range prepared {
				if _, executing := executions[id]; !executing {
					executions[id] = false
				}
			}
			pendingMu.Unlock()
			_ = conn.Close()
			s.closeFileWriteOwner(owner)
			mcpOwner.close()
			for id, preparePending := range executions {
				go func() { _, _ = s.cancelExecution(id, preparePending) }()
			}
		})
	}
	defer closeConnection()
	write := func(frame tcpFrame) error {
		payload, err := json.Marshal(frame)
		if err != nil {
			return err
		}
		var header [4]byte
		binary.BigEndian.PutUint32(header[:], uint32(len(payload)))
		writeMu.Lock()
		err = conn.SetWriteDeadline(time.Now().Add(writeTimeout))
		if err == nil {
			_, err = conn.Write(header[:])
		}
		if err == nil {
			_, err = conn.Write(payload)
		}
		writeMu.Unlock()
		if err != nil {
			closeConnection()
		}
		return err
	}
	failed := false
	for scanner.Scan() {
		var req tcpRequest
		if err := json.Unmarshal(scanner.Bytes(), &req); err != nil {
			_ = write(tcpFrame{Type: daemonrpc.FrameResult, OK: &failed, Code: "bad_request", Error: err.Error()})
			return
		}
		if req.ID == "" || req.Method == "" {
			_ = write(tcpFrame{ID: req.ID, Type: daemonrpc.FrameResult, OK: &failed, Code: "bad_request", Error: "id and method are required"})
			return
		}
		got, want := sha256.Sum256([]byte(req.Token)), sha256.Sum256([]byte(token))
		if req.Token == "" || subtle.ConstantTimeCompare(got[:], want[:]) != 1 {
			_ = write(tcpFrame{ID: req.ID, Type: daemonrpc.FrameResult, OK: &failed, Code: "unauthorized", Error: "unauthorized"})
			return
		}
		var executionID string
		if req.Method == daemonrpc.MethodExecuteCommand {
			var params executeCommandParams
			if json.Unmarshal(req.Params, &params) == nil {
				executionID = params.ExecutionID
			}
		}
		pendingMu.Lock()
		_, duplicate := pending[req.ID]
		if !duplicate && !closed {
			pending[req.ID] = executionID
		}
		wasClosed := closed
		pendingMu.Unlock()
		if wasClosed {
			return
		}
		if duplicate {
			_ = write(tcpFrame{ID: req.ID, Type: daemonrpc.FrameResult, OK: &failed, Code: "duplicate_id", Error: "request id already in use"})
			continue
		}
		go func() {
			defer func() {
				pendingMu.Lock()
				delete(pending, req.ID)
				pendingMu.Unlock()
			}()
			var resp response
			switch req.Method {
			case daemonrpc.MethodMCPOpen, daemonrpc.MethodMCPWrite, daemonrpc.MethodMCPClose:
				resp = mcpOwner.handle(req.Method, req.Params, func(data []byte) {
					_ = write(tcpFrame{ID: req.ID, Type: daemonrpc.FrameOutput, Data: base64.StdEncoding.EncodeToString(data)})
				})
			case daemonrpc.MethodExecuteCommand:
				var params executeCommandParams
				if err := json.Unmarshal(req.Params, &params); err != nil {
					resp = response{OK: false, Code: "bad_params", Error: err.Error()}
				} else {
					err := s.checkAccepting()
					if err != nil {
						resp = errorResponse(err)
					} else {
						result, runErr := s.executeCommandWithOutput(params, func(data []byte) {
							_ = write(tcpFrame{ID: req.ID, Type: daemonrpc.FrameOutput, Data: base64.StdEncoding.EncodeToString(data)})
						})
						pendingMu.Lock()
						delete(prepared, strings.TrimSpace(params.ExecutionID))
						pendingMu.Unlock()
						if runErr != nil {
							resp = errorResponse(runErr)
						} else {
							resp = response{OK: true, Result: result}
						}
					}
				}
			case daemonrpc.MethodCancelExecution:
				var params cancelExecutionParams
				if err := json.Unmarshal(req.Params, &params); err != nil {
					resp = response{OK: false, Code: "bad_params", Error: err.Error()}
				} else {
					err := s.checkAccepting()
					if err != nil {
						resp = errorResponse(err)
					} else {
						stopped, stopErr := s.cancelExecutionAndWait(params.ExecutionID, params.PreparePending)
						if stopErr == nil && stopped {
							pendingMu.Lock()
							delete(prepared, strings.TrimSpace(params.ExecutionID))
							pendingMu.Unlock()
						}
						if stopErr != nil {
							resp = errorResponse(stopErr)
						} else {
							resp = response{OK: true, Result: daemonrpc.CancelStopResult{Stopped: stopped}}
						}
					}
				}
			default:
				resp = s.dispatch(request{Method: req.Method, Params: req.Params, writeOwner: owner})
				if req.Method == daemonrpc.MethodPrepareExecution && resp.OK {
					var params cancelExecutionParams
					if json.Unmarshal(req.Params, &params) == nil {
						id := strings.TrimSpace(params.ExecutionID)
						pendingMu.Lock()
						wasClosed := closed
						if !wasClosed {
							prepared[id] = struct{}{}
						}
						pendingMu.Unlock()
						if wasClosed {
							_, _ = s.cancelExecution(id, false)
						}
					}
				}
			}
			ok := resp.OK
			writeErr := write(tcpFrame{ID: req.ID, Type: daemonrpc.FrameResult, OK: &ok, Result: resp.Result, Error: resp.Error, Code: resp.Code})
			if resp.afterWrite != nil {
				resp.afterWrite(writeErr)
			}
		}()
	}
}

func (s *Server) cancelExecutionAndWait(id string, preparePending bool) (bool, error) {
	if strings.TrimSpace(id) == "" {
		return false, errors.New("execution_id is required")
	}
	cancelled, err := s.cancelExecution(id, preparePending)
	s.runningMu.Lock()
	running := s.running[id]
	s.runningMu.Unlock()
	if err != nil || !cancelled || running == nil {
		return cancelled, err
	}
	select {
	case <-running.done:
		return true, nil
	case <-time.After(10 * time.Second):
		return false, fmt.Errorf("execution %s did not stop", id)
	}
}
