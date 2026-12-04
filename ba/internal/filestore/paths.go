package filestore

import (
	"context"
	"errors"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// Resolve maps a logical path inside a user root to an absolute filesystem
// path.
//
// The logical path is what a model sees: "/reports/q3.xlsx". The mapping is
// deliberately the only place that knows about the user root, so an error
// message cannot leak the mount point or the Blade OS user id.
//
// A root is required and must be absolute: without one the caller would be
// operating on the process working directory, which is shared by every user.
func Resolve(root, logical string) (string, error) {
	if strings.TrimSpace(root) == "" || !filepath.IsAbs(root) {
		return "", Errorf(CodeInvalid, "user root must be an absolute path")
	}
	clean, ok := cleanLogical(logical)
	if !ok {
		return "", ErrForbidden
	}
	full := filepath.Join(root, filepath.FromSlash(clean))
	// Cleanness is checked on the joined result too: a logical path that
	// survives the check above can still combine with a root that ends in "..".
	if !within(root, full) {
		return "", ErrForbidden
	}
	// Enforce root confinement after symlink resolution so a symlink inside the
	// user root (e.g. root/link -> ../other-user) cannot escape cross-user
	// isolation. Walk up to the deepest existing ancestor for not-yet-created
	// target paths.
	if evalRoot, err := filepath.EvalSymlinks(root); err == nil {
		probe := full
		for {
			if evalProbe, err := filepath.EvalSymlinks(probe); err == nil {
				if !within(evalRoot, evalProbe) {
					return "", ErrForbidden
				}
				break
			} else if !errors.Is(err, os.ErrNotExist) {
				break
			}
			parent := filepath.Dir(probe)
			if parent == probe || !within(root, parent) {
				break
			}
			probe = parent
		}
	}
	return full, nil
}

// cleanLogical normalises a logical path and reports whether it stays inside
// the user root. Traversal, absolute escapes and NUL bytes are refused rather
// than clamped: a caller that asked for "../../etc/passwd" has a bug, and
// silently answering for "/etc/passwd" hides it.
//
// The root itself ("/") is valid and means the user directory: listing it is a
// normal first step, and refusing it would make "what do I have?" unanswerable.
func cleanLogical(logical string) (string, bool) {
	if strings.ContainsRune(logical, 0) {
		return "", false
	}
	trimmed := strings.TrimSpace(logical)
	if trimmed == "" {
		return "", false
	}
	slash := strings.ReplaceAll(trimmed, "\\", "/")
	for _, part := range strings.Split(slash, "/") {
		if part == ".." {
			return "", false
		}
	}
	cleaned := path.Clean("/" + slash)
	return strings.TrimPrefix(cleaned, "/"), true
}

func within(root, full string) bool {
	relative, err := filepath.Rel(root, full)
	if err != nil {
		return false
	}
	return relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator))
}

// Logical converts an absolute path under root back to the logical form, so the
// service answers in the same vocabulary the caller used.
func Logical(root, full string) string {
	relative, err := filepath.Rel(root, full)
	if err != nil {
		return "/"
	}
	return "/" + filepath.ToSlash(relative)
}

// Classify maps a filesystem error to a wire code.
//
// Existence is the only class the OS can prove. Permission errors are a
// statement about the caller; timeouts, stale handles and I/O failures say
// nothing about whether the file exists and must stay unavailable.
func Classify(err error) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, os.ErrNotExist):
		return &Error{Code: CodeNotFound, Message: "no such file"}
	case errors.Is(err, os.ErrPermission):
		return &Error{Code: CodeForbidden, Message: "permission denied"}
	case errors.Is(err, os.ErrDeadlineExceeded), errors.Is(err, context.DeadlineExceeded):
		return &Error{Code: CodeUnavailable, Message: "file store timed out"}
	default:
		return &Error{Code: CodeUnavailable, Message: err.Error()}
	}
}
