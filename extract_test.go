package main

import (
	"archive/zip"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

type zipEntry struct {
	name, data string
	mode       fs.FileMode
}

func testZip(t *testing.T, entries ...zipEntry) string {
	t.Helper()
	name := filepath.Join(t.TempDir(), "runtime.zip")
	f, err := os.Create(name)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	z := zip.NewWriter(f)
	for _, e := range entries {
		h := &zip.FileHeader{Name: e.name}
		h.SetMode(e.mode)
		w, err := z.CreateHeader(h)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(w, e.data); err != nil {
			t.Fatal(err)
		}
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	return name
}

func TestExtractRuntime(t *testing.T) {
	entries := []zipEntry{
		{"Framework/Versions/A/", "", fs.ModeDir | 0755},
		{"Framework/Versions/A/Electron Framework", "binary", 0755},
		{"LICENSE", "text", 0644},
	}
	filename := entries[1].name
	if runtime.GOOS != "windows" {
		filename = "Framework/Electron Framework"
		entries = append([]zipEntry{
			{filename, "Versions/Current/Electron Framework", fs.ModeSymlink},
			{"Framework/Versions/Current", "A", fs.ModeSymlink},
			{"Framework/license", "../LICENSE", fs.ModeSymlink},
		}, entries...)
	}
	dest := t.TempDir()
	if err := extractZip(testZip(t, entries...), dest); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dest, filename)
	if data, err := os.ReadFile(file); err != nil || string(data) != "binary" {
		t.Fatalf("reading framework: %q, %v", data, err)
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(file)
		if err != nil || info.Mode()&0100 == 0 {
			t.Fatalf("missing executable bit: %v, %v", info, err)
		}
		if link, err := os.Readlink(filepath.Join(dest, "Framework/license")); err != nil || link != "../LICENSE" {
			t.Fatalf("invalid link: %q, %v", link, err)
		}
	}
}

func TestExtractRejectsUnsafeEntries(t *testing.T) {
	for label, entries := range map[string][]zipEntry{
		"traversal":      {{"../outside", "", 0644}},
		"absolute":       {{"/absolute", "", 0644}},
		"drive":          {{"C:/file", "", 0644}},
		"backslash":      {{"a\\..\\file", "", 0644}},
		"duplicate":      {{"file", "a", 0644}, {"file", "b", 0644}},
		"pipe":           {{"pipe", "", fs.ModeNamedPipe}},
		"absolute link":  {{"dir/link", "/outside", fs.ModeSymlink}},
		"drive link":     {{"dir/link", "C:/outside", fs.ModeSymlink}},
		"escaping link":  {{"dir/link", "../../outside", fs.ModeSymlink}},
		"indirect link":  {{"dir/link", "other/../file", fs.ModeSymlink}},
		"oversized link": {{"link", strings.Repeat("x", 4097), fs.ModeSymlink}},
		"link parent":    {{"link", "dir", fs.ModeSymlink}, {"link/file", "bad", 0644}},
	} {
		t.Run(label, func(t *testing.T) {
			if err := extractZip(testZip(t, entries...), t.TempDir()); err == nil {
				t.Fatal("unexpectedly extracted unsafe archive")
			}
		})
	}
}

func TestExtractRefusesPreexistingLink(t *testing.T) {
	dest, outside := t.TempDir(), t.TempDir()
	if err := os.Symlink(outside, filepath.Join(dest, "dir")); err != nil {
		t.Skip(err)
	}
	if err := extractZip(testZip(t, zipEntry{"dir/file", "bad", 0644}), dest); err == nil {
		t.Fatal("unexpectedly extracted into a non-empty destination")
	}
	if _, err := os.Stat(filepath.Join(outside, "file")); !os.IsNotExist(err) {
		t.Fatal("write escaped staging directory")
	}
}
