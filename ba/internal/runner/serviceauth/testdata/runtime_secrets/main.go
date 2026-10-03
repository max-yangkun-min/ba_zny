// Test-only Python/Go unified-envelope interoperability bridge.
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
		Key, Session, Run, Ciphertext, RegistryToken string
		Env                                          map[string]string
	}
	if err := json.NewDecoder(os.Stdin).Decode(&input); err != nil {
		panic(err)
	}
	key, err := hex.DecodeString(input.Key)
	if err != nil {
		panic(err)
	}
	if input.Ciphertext != "" {
		value, err := serviceauth.DecryptRuntimeSecrets(key, input.Session, input.Run, input.Ciphertext)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		_ = json.NewEncoder(os.Stdout).Encode(value)
	} else {
		value, err := serviceauth.EncryptRuntimeSecrets(key, input.Session, input.Run, serviceauth.RuntimeSecrets{RuntimeEnv: input.Env, RegistryToken: input.RegistryToken})
		if err != nil {
			panic(err)
		}
		_ = json.NewEncoder(os.Stdout).Encode(value)
	}
}
