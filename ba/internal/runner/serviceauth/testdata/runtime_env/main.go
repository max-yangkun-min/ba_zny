// Test-only bridge for Python/Go encryption interoperability.
package main

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	"os"
)

func main() {
	var input struct {
		Key, Session, Run, Ciphertext string
		Env                           map[string]string
	}
	if err := json.NewDecoder(os.Stdin).Decode(&input); err != nil {
		panic(err)
	}
	key, err := hex.DecodeString(input.Key)
	if err != nil {
		panic(err)
	}
	if input.Ciphertext != "" {
		env, err := serviceauth.DecryptRuntimeEnv(key, input.Session, input.Run, input.Ciphertext)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		_ = json.NewEncoder(os.Stdout).Encode(env)
	} else {
		ciphertext, err := serviceauth.EncryptRuntimeEnv(key, input.Session, input.Run, input.Env)
		if err != nil {
			panic(err)
		}
		_ = json.NewEncoder(os.Stdout).Encode(ciphertext)
	}
}
