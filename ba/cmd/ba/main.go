package main

import (
	"flag"
	"fmt"
	"github.com/blade-hq/blade-agent/ba/internal/testkit"
	"os"

	"github.com/blade-hq/blade-agent/ba/internal/server"
)

var version = "dev"

func main() {
	if len(os.Args) == 2 && os.Args[1] == "version" {
		fmt.Println(version)
		return
	}
	if len(os.Args) >= 2 && os.Args[1] == "serve" {
		if err := server.Run(os.Args[2:]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if len(os.Args) >= 2 && os.Args[1] == "routes" {
		if err := server.GenerateRoutes(os.Args[2:]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if len(os.Args) >= 2 && os.Args[1] == "diff" {
		flags := flag.NewFlagSet("diff", flag.ContinueOnError)
		expected, actual := flags.String("expected", "", "expected JSON file"), flags.String("actual", "", "actual JSON file")
		if err := flags.Parse(os.Args[2:]); err != nil || *expected == "" || *actual == "" {
			fmt.Fprintln(os.Stderr, "usage: ba diff --expected FILE --actual FILE")
			os.Exit(2)
		}
		if err := testkit.CompareFiles(*expected, *actual); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	fmt.Fprintln(os.Stderr, "usage: ba version | ba serve --listen ADDRESS [--dev-fallback URL] | ba routes --nginx | ba routes --nginx-map | ba diff --expected FILE --actual FILE")
	os.Exit(2)
}
