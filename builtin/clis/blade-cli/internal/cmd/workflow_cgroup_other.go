//go:build !linux

package cmd

import "os/exec"

func armStepContainmentPre() (attach func(*exec.Cmd), killAll func(), dir string, ok bool) {
	return nil, nil, "", false
}
