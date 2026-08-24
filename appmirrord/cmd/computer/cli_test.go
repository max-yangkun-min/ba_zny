package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSessionSuffix(t *testing.T) {
	orig := sessionID
	t.Cleanup(func() { sessionID = orig })

	sessionID = ""
	if s := sessionSuffix(); s != "" {
		t.Fatalf("空 session id 应该退化为空后缀，got %q", s)
	}

	sessionID = "abc/def!! ??"
	got := sessionSuffix()
	if len(got) < 2 || got[0] != '-' {
		t.Fatalf("非空 session id 应该产生 -前缀 后缀，got %q", got)
	}
	for _, r := range got[1:] {
		ok := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '.' || r == '-'
		if !ok {
			t.Fatalf("后缀里出现了未清洗的字符 %q: %q", r, got)
		}
	}
}

func TestCachePathSessionIsolation(t *testing.T) {
	orig := sessionID
	t.Cleanup(func() { sessionID = orig })
	os.Unsetenv("BLADE_COMPUTER_CACHE")

	sessionID = "session-a"
	pathA := cachePath()
	sessionID = "session-b"
	pathB := cachePath()

	if pathA == pathB {
		t.Fatalf("不同会话不应该算出同一个缓存路径: %s", pathA)
	}
}

func TestCacheRoundTrip(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("BLADE_COMPUTER_CACHE", filepath.Join(dir, "cache.json"))

	if got, err := loadCache(); err != nil || got != nil {
		t.Fatalf("不存在的缓存文件应该返回 nil, nil，got %v, %v", got, err)
	}

	want := cachedTarget{Exec: "/opt/apps/x", Args: []string{"a", "b"}, Display: ":99", Width: 800, Height: 600}
	if err := saveCache(want); err != nil {
		t.Fatalf("写缓存失败: %v", err)
	}
	got, err := loadCache()
	if err != nil {
		t.Fatalf("读缓存失败: %v", err)
	}
	if got == nil || got.Exec != want.Exec || got.Display != want.Display || got.Width != want.Width {
		t.Fatalf("读回的缓存内容不符: %+v", got)
	}
}

func TestCacheCorruptTreatedAsMissing(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "cache.json")
	t.Setenv("BLADE_COMPUTER_CACHE", path)
	if err := os.WriteFile(path, []byte("not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	got, err := loadCache()
	if err != nil {
		t.Fatalf("损坏的缓存应该当没有，不该返回 error: %v", err)
	}
	if got != nil {
		t.Fatalf("损坏的缓存应该返回 nil, got %+v", got)
	}
}

func TestSplitDashArgs(t *testing.T) {
	before, after := splitDashArgs([]string{"--exec", "/bin/foo", "--", "-scenario", "x.txt"})
	if len(before) != 2 || before[0] != "--exec" || before[1] != "/bin/foo" {
		t.Fatalf("before 不符: %v", before)
	}
	if len(after) != 2 || after[0] != "-scenario" || after[1] != "x.txt" {
		t.Fatalf("after 不符: %v", after)
	}

	before2, after2 := splitDashArgs([]string{"--exec", "/bin/foo"})
	if len(after2) != 0 {
		t.Fatalf("没有 -- 时 after 应该为空: %v", after2)
	}
	if len(before2) != 2 {
		t.Fatalf("没有 -- 时 before 应该是全部参数: %v", before2)
	}
}

func TestCheckBounds(t *testing.T) {
	tgt := &cachedTarget{Width: 800, Height: 600}
	if err := checkBounds(tgt, 0, 0); err != nil {
		t.Fatalf("(0,0) 应该在界内: %v", err)
	}
	if err := checkBounds(tgt, 799, 599); err != nil {
		t.Fatalf("(799,599) 应该在界内: %v", err)
	}
	if err := checkBounds(tgt, 800, 0); err == nil {
		t.Fatal("x==width 应该越界")
	}
	if err := checkBounds(tgt, 0, 600); err == nil {
		t.Fatal("y==height 应该越界")
	}
	if err := checkBounds(tgt, -1, 0); err == nil {
		t.Fatal("负坐标应该越界")
	}
}

func TestXdotoolButton(t *testing.T) {
	cases := map[string]int{"left": 1, "middle": 2, "right": 3}
	for name, want := range cases {
		got, err := xdotoolButton(name)
		if err != nil || got != want {
			t.Fatalf("xdotoolButton(%q) = %d, %v; want %d, nil", name, got, err, want)
		}
	}
	if _, err := xdotoolButton("unknown"); err == nil {
		t.Fatal("未知按钮应该报错")
	}
}

func TestAbs(t *testing.T) {
	if abs(-5) != 5 || abs(5) != 5 || abs(0) != 0 {
		t.Fatal("abs 计算错误")
	}
}
