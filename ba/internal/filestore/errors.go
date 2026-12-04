// Package filestore is the file service used by the lite chat runtime.
//
// The service owns the only path where a lite session reads or writes a user's
// files. It resolves a logical path against one user root on a shared mount
// (NFS in production) and never exposes the mount point, export path or the
// Blade OS user id to the caller.
//
// Errors are classified once, here, and the classification is part of the
// protocol. The three classes must not be folded into one another by a client:
// reporting a timeout as "not found" makes a model believe a file is absent and
// then overwrite it, which loses data without any error.
package filestore

import (
	"errors"
	"fmt"
)

// Error codes carried on the wire. A client switches on Code, never on the
// message, so the classification survives rewording.
const (
	// CodeNotFound means the path does not exist for this user. It is a fact
	// about the user's files and may be presented to a model as one.
	CodeNotFound = "not_found"
	// CodeUnavailable means the service or the mount could not answer: timeout,
	// stale handle, unreachable backend. The file may exist. Callers must retry
	// or report a temporary problem, never a missing file.
	CodeUnavailable = "unavailable"
	// CodeForbidden means the caller may not touch this path, including any
	// attempt to escape the user root.
	CodeForbidden = "forbidden"
	// CodeInvalid means the request itself was malformed (empty path, bad user
	// id). It is not a statement about the file.
	CodeInvalid = "invalid"
	// CodeTooLarge means the file exceeds the caller's read limit.
	CodeTooLarge = "too_large"
	// CodeConflict means a compare-and-set write lost: the file changed after
	// the caller read it.
	CodeConflict = "conflict"
)

// Error is the error shape shared by the service and its client.
type Error struct {
	Code    string
	Message string
}

func (e *Error) Error() string {
	if e.Message == "" {
		return e.Code
	}
	return e.Code + ": " + e.Message
}

// Is lets callers compare by code: errors.Is(err, filestore.ErrNotFound).
func (e *Error) Is(target error) bool {
	var other *Error
	if !errors.As(target, &other) {
		return false
	}
	return e.Code == other.Code
}

var (
	ErrNotFound    = &Error{Code: CodeNotFound}
	ErrUnavailable = &Error{Code: CodeUnavailable}
	ErrForbidden   = &Error{Code: CodeForbidden, Message: "path is outside the user root"}
	ErrInvalid     = &Error{Code: CodeInvalid}
)

// Errorf builds a classified error with a message.
func Errorf(code, format string, args ...any) *Error {
	return &Error{Code: code, Message: fmt.Sprintf(format, args...)}
}

// CodeOf returns the wire code for an error, defaulting to unavailable. The
// default matters: an unrecognised failure must not be read as "not found".
func CodeOf(err error) string {
	if err == nil {
		return ""
	}
	var classified *Error
	if errors.As(err, &classified) {
		return classified.Code
	}
	return CodeUnavailable
}

// FromCode rebuilds a classified error from a wire code.
func FromCode(code, message string) error {
	switch code {
	case "":
		return nil
	case CodeNotFound:
		return &Error{Code: code, Message: message}
	case CodeForbidden:
		return &Error{Code: code, Message: message}
	case CodeInvalid:
		return &Error{Code: code, Message: message}
	case CodeTooLarge:
		return &Error{Code: code, Message: message}
	case CodeConflict:
		return &Error{Code: code, Message: message}
	default:
		return &Error{Code: CodeUnavailable, Message: message}
	}
}
