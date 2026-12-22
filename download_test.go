package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

const testReleaseURL = "https://github.com/electron/electron/releases/download/v1.0.0/runtime.zip"

type fakeTransport func(*http.Request) (*http.Response, error)

func (f fakeTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func testResponse(status int, content string) *http.Response {
	return &http.Response{StatusCode: status, Header: make(http.Header),
		Body: io.NopCloser(strings.NewReader(content)), ContentLength: int64(len(content))}
}

func TestRuntimeDownload(t *testing.T) {
	const archive = "a\x00test archive"
	dest := filepath.Join(t.TempDir(), "runtime.zip")
	checksum := fmt.Sprintf("%x", sha256.Sum256([]byte(archive)))
	requests := 0
	transport := fakeTransport(func(req *http.Request) (*http.Response, error) {
		requests++
		if req.Method != http.MethodGet || req.URL.Scheme != "https" {
			t.Fatal("expected HTTPS GET")
		}
		if requests == 1 {
			redirect := testResponse(302, "")
			redirect.Header.Set("Location", "https://release-assets.githubusercontent.com/asset?signature=private")
			return redirect, nil
		}
		return testResponse(200, archive), nil
	})
	fetch := func() error {
		return fetchRuntime(context.Background(), testReleaseURL, checksum, dest, transport, int64(len(archive)))
	}
	if err := fetch(); err != nil {
		t.Fatal(err)
	}
	if err := fetch(); err == nil || requests != 2 {
		t.Fatal("expected one redirect and no second download over the existing file")
	}
	data, err := os.ReadFile(dest)
	if err != nil || string(data) != archive {
		t.Fatal("missing or altered archive")
	}
	info, err := os.Stat(dest)
	if err != nil || (runtime.GOOS != "windows" && info.Mode().Perm() != 0600) {
		t.Fatal("archive should be private")
	}
}

func TestRuntimeDownloadRejectsInvalidInput(t *testing.T) {
	dest := filepath.Join(t.TempDir(), "private.zip")
	valid := fmt.Sprintf("%x", sha256.Sum256([]byte("ok")))
	for _, tc := range []struct {
		name, url, checksum string
		status              int
		body                string
	}{
		{"insecure URL", "http://github.com/electron/electron/releases/download/private", valid, 0, ""},
		{"invalid hash", testReleaseURL, "private", 0, ""},
		{"transport error", testReleaseURL, valid, -1, ""},
		{"redirect downgrade", testReleaseURL, valid, 302, ""},
		{"partial response", testReleaseURL, valid, 206, "ok"},
		{"server error", testReleaseURL, valid, 500, "private"},
		{"known size", testReleaseURL, valid, 200, "oversize"},
		{"unknown size", testReleaseURL, valid, 200, "streamed"},
		{"incorrect hash", testReleaseURL, valid, 200, "no"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			transport := fakeTransport(func(req *http.Request) (*http.Response, error) {
				if tc.status == 0 || req.URL.Scheme != "https" {
					t.Fatal("unexpected request")
				}
				if tc.status == -1 {
					return nil, errors.New("private details")
				}
				resp := testResponse(tc.status, tc.body)
				if tc.status == 302 {
					resp.Header.Set("Location", "http://example.org/private")
				}
				if tc.body == "streamed" {
					resp.ContentLength = -1
				}
				return resp, nil
			})
			// Oversized bodies must fail even when their checksum is correct.
			if tc.body == "oversize" || tc.body == "streamed" {
				tc.checksum = fmt.Sprintf("%x", sha256.Sum256([]byte(tc.body)))
			}
			err := fetchRuntime(context.Background(), tc.url, tc.checksum, dest, transport, 2)
			if err == nil || strings.Contains(err.Error(), "private") {
				t.Fatal("expected a redacted error")
			}
			if _, err := os.Stat(dest); !os.IsNotExist(err) {
				t.Fatal("partial archive was not removed")
			}
		})
	}
}
