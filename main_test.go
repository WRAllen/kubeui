package main

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"
)

func TestPlatformsAndApp(t *testing.T) {
	for _, osName := range []string{"darwin", "linux", "windows"} {
		for _, arch := range []string{"amd64", "arm64"} {
			a, err := platform(osName, arch)
			if err != nil || len(a.digest) != 64 || a.executable == "" {
				t.Fatalf("incomplete target %s/%s", osName, arch)
			}
		}
	}
	if _, err := platform("linux", "386"); err == nil {
		t.Fatal("unexpected target")
	}
	dir := t.TempDir()
	if err := writeDesktop(dir); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"package.json", "src/main.cjs", "src/preload.cjs", "src/kubie.cjs", "ui/index.html", "ui/app.js", "ui/logs.js", "ui/logo.svg", "ui/app-icon.icns"} {
		if info, err := os.Stat(filepath.Join(dir, name)); err != nil || info.Size() == 0 {
			t.Errorf("missing %s", name)
		}
	}
}

func TestRuntimeRequiresCorrectArchiveAndReusesCache(t *testing.T) {
	base := t.TempDir()
	source := filepath.Join(base, "offline.zip")
	f, err := os.Create(source)
	if err != nil {
		t.Fatal(err)
	}
	archive := zip.NewWriter(f)
	header := &zip.FileHeader{Name: "electron"}
	header.SetMode(0755)
	entry, err := archive.CreateHeader(header)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = entry.Write([]byte("fixture")); err != nil {
		t.Fatal(err)
	}
	if err = archive.Close(); err != nil {
		t.Fatal(err)
	}
	if err = f.Close(); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBEUI_ELECTRON_ZIP", source)
	a := artifact{"fixture", "electron", "wrong"}
	ctx := context.Background()
	if _, err = ensureRuntime(ctx, base, a); err == nil {
		t.Fatal("bad archive accepted")
	}
	contents, err := os.ReadDir(base)
	if err != nil || len(contents) != 1 {
		t.Fatal("incomplete installation retained")
	}
	data, err := os.ReadFile(source)
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(data)
	a.digest = hex.EncodeToString(digest[:])
	first, err := ensureRuntime(ctx, base, a)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBEUI_ELECTRON_ZIP", filepath.Join(base, "does-not-exist"))
	if second, err := ensureRuntime(ctx, base, a); err != nil || second != first {
		t.Fatal("should start from the cache")
	}
}
