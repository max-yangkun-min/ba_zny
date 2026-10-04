//go:build !linux

package main

import "log"

func makeSubreaper() {
	log.Print("child subreaper is only available on Linux")
}
