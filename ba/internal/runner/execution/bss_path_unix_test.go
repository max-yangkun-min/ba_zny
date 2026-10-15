//go:build !windows

package execution

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestBSSRestoresRequestedPathAfterLoginProfile(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "bin with space")
	if err := os.Mkdir(bin, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(bin, "bss-path-audit"), []byte("#!/bin/sh\nprintf PATH_RESTORED"), 0700); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"PATH": bin + ":/usr/bin:/bin", "PRIVATE_TOKEN": "not-in-argv"}
	prefix, callEnv := bssCallEnvironment(env)
	if strings.Contains(prefix, bin) || strings.Contains(prefix, "not-in-argv") || len(env) != 2 {
		t.Fatal("environment leaked to command or caller map was changed")
	}
	// Simulate the observed /etc/profile PATH reset before the command body.
	command := exec.Command("/bin/sh", "-c", "PATH=/usr/bin:/bin; "+prefix+`test -z "${BLADE_INTERNAL_EXEC_PATH+x}" && bss-path-audit`)
	command.Env = os.Environ()
	for key, value := range callEnv {
		command.Env = append(command.Env, key+"="+value)
	}
	output, err := command.CombinedOutput()
	if err != nil || string(output) != "PATH_RESTORED" {
		t.Fatalf("output=%q error=%v", output, err)
	}
	if prefix, _ := bssCallEnvironment(nil); prefix != "" {
		t.Fatal("unconfigured PATH changed shell behavior")
	}
}
