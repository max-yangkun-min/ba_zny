package tools

import (
	"context"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"testing"
)

func TestInputAttachmentMarkersCannotEscapeExecutionWorkspace(t *testing.T) {
	for _, tc := range []struct{ name, namespace, cwd, input string }{
		{"drive absolute", "native", `C:\work`, `C:\Users\Alice\secret.png`},
		{"drive forward slash", "native", `C:\work`, `C:/Users/Alice/secret.png`},
		{"drive relative", "native", `C:\work`, `C:secret.png`},
		{"UNC", "native", `C:\work`, `\\host\share\secret.png`},
		{"root relative", "native", `C:\work`, `\Users\Alice\secret.png`},
		{"device", "native", `C:\work`, `\\?\C:\secret.png`},
		{"parent", "native", `C:\work`, `..\secret.png`},
		{"nested parent", "native", `C:\work`, `images\..\..\secret.png`},
		{"home Windows", "native", `C:\work`, `$HOME\secret.png`},
		{"home POSIX", "sandbox", "/workspace/project", "$HOME/secret.png"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := &fakeEnvironment{}
			d := &Dispatcher{execution: env, spec: serverapi.RunSpec{PathNamespace: tc.namespace, CWD: tc.cwd, RuntimeHome: "/private"}}
			text := "[附件: " + tc.input + "]"
			_, err := sessions.PrepareInputAttachments(context.Background(), t.TempDir(), "s1", text, d.ReadInputAttachment)
			if env.path != "" {
				t.Fatalf("untrusted marker read execution path %q", env.path)
			}
			if err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestInputAttachmentSafeRelativePathsUseBoundNamespace(t *testing.T) {
	for _, tc := range []struct{ namespace, cwd, input, want string }{
		{"native", `C:\work`, `images\图.png`, `C:\work\images\图.png`},
		{"native", `C:\work`, `images/图.png`, `C:\work\images\图.png`},
		{"sandbox", "/workspace/project", "images/图.png", "/workspace/project/images/图.png"},
		{"sandbox", "/workspace/project", `literal\name.png`, `/workspace/project/literal\name.png`},
	} {
		env := &fakeEnvironment{}
		d := &Dispatcher{execution: env, spec: serverapi.RunSpec{PathNamespace: tc.namespace, CWD: tc.cwd}}
		if _, err := d.ReadInputAttachment(context.Background(), tc.input); err != nil {
			t.Fatal(err)
		}
		if env.path != tc.want {
			t.Fatalf("read %q; want %q", env.path, tc.want)
		}
	}
}
