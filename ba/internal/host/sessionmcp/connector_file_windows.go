//go:build windows

package sessionmcp

import "os"

func openConnectorFile(root *os.Root, name string) (*os.File, error) { return root.Open(name) }
