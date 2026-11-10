// Package fsopen opens regular files relative to a directory descriptor for
// the workspace and session readers, without following links or blocking on
// FIFOs, and tolerating files that are briefly busy on shared mounts.
package fsopen
