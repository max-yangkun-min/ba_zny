package main

import (
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

func mustPrepare(t *testing.T, dir string, ttl time.Duration, now time.Time) {
	t.Helper()
	if err := prepareProfile(dir, ttl, now); err != nil {
		t.Fatalf("prepareProfile: %v", err)
	}
}

func writeStamp(t *testing.T, dir, content string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, profileStampName), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func writeMarker(t *testing.T, dir string) string {
	t.Helper()
	p := filepath.Join(dir, "Default", "Cookies")
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte("cookie-data"), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestPrepareProfileCreatesDirAndStamp(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "profile")
	now := time.Unix(1_700_000_000, 0)
	mustPrepare(t, dir, 168*time.Hour, now)

	b, err := os.ReadFile(filepath.Join(dir, profileStampName))
	if err != nil {
		t.Fatalf("stamp 未创建: %v", err)
	}
	if got := string(b); got != strconv.FormatInt(now.Unix(), 10) {
		t.Fatalf("stamp 内容 = %q, 期望首次创建时刻 %d", got, now.Unix())
	}
}

func TestPrepareProfileKeepsDataWithinTTL(t *testing.T) {
	dir := t.TempDir()
	created := time.Unix(1_700_000_000, 0)
	mustPrepare(t, dir, 168*time.Hour, created)
	marker := writeMarker(t, dir)

	// 第二天（TTL 内）：数据在，stamp 不变（创建时间起算的硬上限）
	mustPrepare(t, dir, 168*time.Hour, created.Add(24*time.Hour))
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("TTL 内数据被误清: %v", err)
	}
	b, _ := os.ReadFile(filepath.Join(dir, profileStampName))
	if string(b) != strconv.FormatInt(created.Unix(), 10) {
		t.Fatalf("stamp 被改写为 %q，TTL 应从首次创建起算而非最后使用", b)
	}
}

func TestPrepareProfileWipesExpired(t *testing.T) {
	dir := t.TempDir()
	created := time.Unix(1_700_000_000, 0)
	mustPrepare(t, dir, 168*time.Hour, created)
	marker := writeMarker(t, dir)

	// 明年：整目录清除重建，stamp 重置为新时刻
	now := created.Add(365 * 24 * time.Hour)
	mustPrepare(t, dir, 168*time.Hour, now)
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("超龄 profile 未被清除, stat err=%v", err)
	}
	b, err := os.ReadFile(filepath.Join(dir, profileStampName))
	if err != nil {
		t.Fatalf("重建后 stamp 缺失: %v", err)
	}
	if string(b) != strconv.FormatInt(now.Unix(), 10) {
		t.Fatalf("重建后 stamp = %q, 期望 %d", b, now.Unix())
	}
}

func TestPrepareProfileZeroTTLNeverExpires(t *testing.T) {
	dir := t.TempDir()
	created := time.Unix(1_700_000_000, 0)
	mustPrepare(t, dir, 0, created)
	marker := writeMarker(t, dir)

	mustPrepare(t, dir, 0, created.Add(10*365*24*time.Hour))
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("ttl=0 应永不过期，数据被清: %v", err)
	}
}

func TestPrepareProfileCorruptStampWipesWhenTTLOn(t *testing.T) {
	dir := t.TempDir()
	marker := writeMarker(t, dir)
	writeStamp(t, dir, "not-a-number")

	// 坏 stamp 按过期处理：否则坏 stamp = 永不过期，破坏 TTL 硬上限的可预测性
	now := time.Unix(1_700_000_000, 0)
	mustPrepare(t, dir, 168*time.Hour, now)
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("坏 stamp 未触发清除, stat err=%v", err)
	}
	b, _ := os.ReadFile(filepath.Join(dir, profileStampName))
	if string(b) != strconv.FormatInt(now.Unix(), 10) {
		t.Fatalf("重建后 stamp = %q, 期望 %d", b, now.Unix())
	}
}

func TestPrepareProfileCorruptStampRewrittenWhenTTLOff(t *testing.T) {
	dir := t.TempDir()
	marker := writeMarker(t, dir)
	writeStamp(t, dir, "garbage")

	now := time.Unix(1_700_000_000, 0)
	mustPrepare(t, dir, 0, now)
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("ttl=0 时坏 stamp 不应清数据: %v", err)
	}
	b, _ := os.ReadFile(filepath.Join(dir, profileStampName))
	if string(b) != strconv.FormatInt(now.Unix(), 10) {
		t.Fatalf("坏 stamp 应被重写为 %d, 实际 %q", now.Unix(), b)
	}
}

func TestPrepareProfileRemovesSingletonLocks(t *testing.T) {
	dir := t.TempDir()
	now := time.Unix(1_700_000_000, 0)
	mustPrepare(t, dir, 168*time.Hour, now)

	// SingletonLock 是 Chrome 写的悬空符号链接（hostname-pid），其余是普通文件
	if err := os.Symlink("somehost-12345", filepath.Join(dir, "SingletonLock")); err != nil {
		t.Fatal(err)
	}
	for _, n := range []string{"SingletonSocket", "SingletonCookie"} {
		if err := os.WriteFile(filepath.Join(dir, n), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	mustPrepare(t, dir, 168*time.Hour, now.Add(time.Hour))
	for _, n := range []string{"SingletonLock", "SingletonSocket", "SingletonCookie"} {
		if _, err := os.Lstat(filepath.Join(dir, n)); !os.IsNotExist(err) {
			t.Fatalf("残留锁 %s 未被清除, err=%v", n, err)
		}
	}
}
