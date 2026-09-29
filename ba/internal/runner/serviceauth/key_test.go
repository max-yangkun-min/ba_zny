package serviceauth

import (
	"bytes"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func TestConcurrentKeyCreationAndDaemonSeparation(t *testing.T) {
	root := t.TempDir()
	var wg sync.WaitGroup
	keys := make(chan []byte, 16)
	for range 16 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			key, err := LoadOrCreate(root)
			if err != nil {
				t.Errorf("LoadOrCreate: %v", err)
				return
			}
			keys <- key
		}()
	}
	wg.Wait()
	close(keys)
	var first []byte
	for key := range keys {
		if first == nil {
			first = key
		} else if !bytes.Equal(first, key) {
			t.Fatal("concurrent callers received different keys")
		}
	}
	if info, err := os.Stat(filepath.Join(root, fileName)); err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("key mode: %v, %v", info, err)
	}
	a, _ := DaemonToken(first, "container-a")
	b, _ := DaemonToken(first, "container-b")
	if a == b || a == "" || b == "" {
		t.Fatal("daemon tokens must be container-specific")
	}
}
