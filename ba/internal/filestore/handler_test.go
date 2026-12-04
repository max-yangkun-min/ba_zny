package filestore

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func testServer(t *testing.T) (*httptest.Server, string) {
	t.Helper()
	root := t.TempDir()
	handler := &Handler{
		Token: "secret",
		Root: func(userID string) (string, error) {
			if userID != "u1" {
				return "", &Error{Code: CodeForbidden, Message: "unknown user"}
			}
			return root, nil
		},
	}
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	return server, root
}

func TestHandlerRequiresToken(t *testing.T) {
	server, _ := testServer(t)
	response, err := http.Get(server.URL + "/v1/files?path=/a.txt")
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", response.StatusCode)
	}
}

func TestClientWriteThenRead(t *testing.T) {
	server, _ := testServer(t)
	client, err := New(server.URL, "u1", "secret")
	if err != nil {
		t.Fatal(err)
	}
	info, err := client.Write(context.Background(), "/docs/a.txt", []byte("hello"), "")
	if err != nil {
		t.Fatalf("Write: %v", err)
	}
	if !info.Exists {
		t.Fatal("Write reported a missing file")
	}
	data, err := client.Read(context.Background(), "/docs/a.txt", 0)
	if err != nil || string(data) != "hello" {
		t.Fatalf("Read = %q, %v", data, err)
	}
}

func TestClientMissingFileIsNotFound(t *testing.T) {
	server, _ := testServer(t)
	client, _ := New(server.URL, "u1", "secret")
	_, err := client.Read(context.Background(), "/nope.txt", 0)
	if CodeOf(err) != CodeNotFound {
		t.Fatalf("Read missing = %v, want not_found", err)
	}
}

func TestClientUnreachableIsNotNotFound(t *testing.T) {
	client, err := New("http://127.0.0.1:1", "u1", "secret")
	if err != nil {
		t.Fatal(err)
	}
	client.Timeout = 2e9
	if _, err := client.Read(context.Background(), "/a.txt", 0); CodeOf(err) != CodeUnavailable {
		t.Fatalf("unreachable read = %v, want unavailable", err)
	}
}

func TestClientEscapesAreRefusedNotMissing(t *testing.T) {
	server, _ := testServer(t)
	client, _ := New(server.URL, "u1", "secret")
	_, err := client.Read(context.Background(), "../other/secret.txt", 0)
	if CodeOf(err) != CodeForbidden {
		t.Fatalf("escape = %v, want forbidden", err)
	}
}

func TestHandlerCompareAndSetRejectsStaleVersion(t *testing.T) {
	server, _ := testServer(t)
	client, _ := New(server.URL, "u1", "secret")
	first, err := client.Write(context.Background(), "/c.txt", []byte("one"), "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.Write(context.Background(), "/c.txt", []byte("two"), first.Version); err != nil {
		t.Fatalf("write with current version: %v", err)
	}
	// The version changed with the previous write, so reusing it must fail.
	if _, err := client.Write(context.Background(), "/c.txt", []byte("three"), first.Version); CodeOf(err) != CodeConflict {
		t.Fatalf("stale write = %v, want conflict", err)
	}
	data, err := client.Read(context.Background(), "/c.txt", 0)
	if err != nil || string(data) != "two" {
		t.Fatalf("content after rejected write = %q, %v", data, err)
	}
}

func TestHandlerHeadReportsExistence(t *testing.T) {
	server, _ := testServer(t)
	client, _ := New(server.URL, "u1", "secret")
	if _, err := client.Write(context.Background(), "/h.txt", []byte("x"), ""); err != nil {
		t.Fatal(err)
	}
	request, _ := http.NewRequest(http.MethodHead, server.URL+"/v1/files?path=/h.txt", nil)
	request.Header.Set("X-Blade-User", "u1")
	request.Header.Set("Authorization", "Bearer secret")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("HEAD existing = %d", response.StatusCode)
	}
}

func TestStoreClassifiesTimeoutAsUnavailable(t *testing.T) {
	if CodeOf(Classify(context.DeadlineExceeded)) != CodeUnavailable {
		t.Fatal("deadline must classify as unavailable")
	}
	if CodeOf(Classify(os.ErrNotExist)) != CodeNotFound {
		t.Fatal("not-exist must classify as not_found")
	}
	// An unrecognised failure must never read as a missing file.
	if CodeOf(Classify(errors.New("input/output error"))) != CodeUnavailable {
		t.Fatal("unknown error must classify as unavailable")
	}
}

func TestHandlerListReturnsEntries(t *testing.T) {
	server, root := testServer(t)
	client, _ := New(server.URL, "u1", "secret")
	if _, err := client.Write(context.Background(), "/l/a.txt", []byte("x"), ""); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "l", "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	entries, err := client.List(context.Background(), "/l")
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 || entries[0].Name != "a.txt" || entries[1].Name != "sub" {
		t.Fatalf("entries = %+v", entries)
	}
}

func TestHandlerReadLimitApplies(t *testing.T) {
	root := t.TempDir()
	handler := &Handler{Token: "secret", ReadLimit: 4, Root: func(string) (string, error) { return root, nil }}
	server := httptest.NewServer(handler)
	defer server.Close()
	client, _ := New(server.URL, "u1", "secret")
	if _, err := client.Write(context.Background(), "/big.txt", bytes.Repeat([]byte("x"), 10), ""); err != nil {
		t.Fatal(err)
	}
	if _, err := client.Read(context.Background(), "/big.txt", 0); CodeOf(err) != CodeTooLarge {
		t.Fatalf("read over limit = %v, want too_large", err)
	}
}
