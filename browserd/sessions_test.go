package main

import (
	"os"
	"path/filepath"
	"testing"
)

func newTestRegistry(t *testing.T) *ownerRegistry {
	t.Helper()
	old := ownersFile
	ownersFile = filepath.Join(t.TempDir(), "owners.json")
	t.Cleanup(func() { ownersFile = old })
	return loadOwners()
}

func TestOwnerRegistryClaimAndGuard(t *testing.T) {
	r := newTestRegistry(t)
	r.claim("tab-a", "sess-1")
	r.claim("tab-b", "sess-2")
	if got := r.ownerOf("tab-a"); got != "sess-1" {
		t.Fatalf("ownerOf(tab-a) = %q, want sess-1", got)
	}
	if got := r.ownerOf("tab-unknown"); got != "" {
		t.Fatalf("ownerOf(unknown) = %q, want empty", got)
	}
	// 空参数不登记
	r.claim("", "sess-1")
	r.claim("tab-c", "")
	if got := r.ownerOf("tab-c"); got != "" {
		t.Fatalf("空 session 不应登记, got %q", got)
	}
}

func TestOwnerRegistryPersistAcrossRestart(t *testing.T) {
	r := newTestRegistry(t)
	r.claim("tab-a", "sess-1")
	// 模拟 browserd 重启：重新从盘上加载
	r2 := loadOwners()
	if got := r2.ownerOf("tab-a"); got != "sess-1" {
		t.Fatalf("重启后 ownerOf(tab-a) = %q, want sess-1", got)
	}
}

func TestOwnerRegistryPrune(t *testing.T) {
	r := newTestRegistry(t)
	r.claim("tab-a", "sess-1")
	r.claim("tab-b", "sess-1")
	r.prune(map[string]bool{"tab-b": true})
	if got := r.ownerOf("tab-a"); got != "" {
		t.Fatalf("prune 后 tab-a 应无主, got %q", got)
	}
	if got := r.ownerOf("tab-b"); got != "sess-1" {
		t.Fatalf("prune 不应误删存活 tab, got %q", got)
	}
	// prune 结果也应落盘
	r2 := loadOwners()
	if got := r2.ownerOf("tab-a"); got != "" {
		t.Fatalf("prune 后重载 tab-a 应无主, got %q", got)
	}
}

func TestOwnerRegistryCorruptFileFallsBack(t *testing.T) {
	old := ownersFile
	dir := t.TempDir()
	ownersFile = filepath.Join(dir, "owners.json")
	t.Cleanup(func() { ownersFile = old })
	if err := os.WriteFile(ownersFile, []byte("not-json"), 0o644); err != nil {
		t.Fatal(err)
	}
	r := loadOwners()
	if r.owners == nil {
		t.Fatal("损坏文件应回退为空表而不是 nil")
	}
	r.claim("tab-a", "sess-1")
	if got := r.ownerOf("tab-a"); got != "sess-1" {
		t.Fatalf("回退后应可正常登记, got %q", got)
	}
}
