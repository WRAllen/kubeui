package main

import (
	"archive/zip"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
)

func safeZipPath(name string) bool {
	if name == "." || !fs.ValidPath(name) || strings.ContainsAny(name, "\\:\x00") {
		return false
	}
	for _, part := range strings.Split(name, "/") {
		// Win32 can silently discard trailing dots and spaces.
		if strings.HasSuffix(part, ".") || strings.HasSuffix(part, " ") {
			return false
		}
	}
	return filepath.IsLocal(filepath.FromSlash(name))
}

// extractZip expects a private, empty staging directory owned by the caller.
func extractZip(archivePath, dest string) error {
	info, err := os.Lstat(dest)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return fmt.Errorf("invalid extraction directory %q", dest)
	}
	entries, err := os.ReadDir(dest)
	if err != nil {
		return err
	}
	if len(entries) != 0 {
		return fmt.Errorf("extraction directory must be empty")
	}
	z, err := zip.OpenReader(archivePath)
	if err != nil {
		return err
	}
	defer z.Close()
	if len(z.File) > 20000 {
		return fmt.Errorf("too many files in Electron archive")
	}
	remaining := uint64(1 << 30)
	type link struct{ target, name string }
	var links []link
	for _, f := range z.File {
		name := strings.TrimSuffix(f.Name, "/")
		if !safeZipPath(name) {
			return fmt.Errorf("unsafe archive path %q", f.Name)
		}
		if f.UncompressedSize64 > remaining {
			return fmt.Errorf("Electron archive exceeds 1 GiB when expanded")
		}
		remaining -= f.UncompressedSize64
		filename := filepath.Join(dest, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(filename), 0700); err != nil {
			return err
		}
		switch f.Mode().Type() {
		case fs.ModeDir:
			if err := os.MkdirAll(filename, 0700); err != nil {
				return err
			}
		case 0:
			if err := extractFile(f, filename); err != nil {
				return fmt.Errorf("extract %q: %w", name, err)
			}
		case fs.ModeSymlink:
			target, err := readLink(f, name)
			if err != nil {
				return err
			}
			links = append(links, link{target, filename})
		default:
			return fmt.Errorf("unsupported archive entry %q", name)
		}
	}
	// All parents now exist as real directories. Symlink creation cannot
	// replace them, so no entry can redirect a later write through a link.
	for _, l := range links {
		if err := os.Symlink(l.target, l.name); err != nil {
			return err
		}
	}
	return nil
}

func extractFile(f *zip.File, filename string) error {
	src, err := f.Open()
	if err != nil {
		return err
	}
	defer src.Close()
	mode := 0600 | (f.Mode().Perm() & 0755)
	dst, err := os.OpenFile(filename, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	n, err := io.Copy(dst, io.LimitReader(src, int64(f.UncompressedSize64)+1))
	closeErr := dst.Close()
	if err != nil {
		return err
	}
	if uint64(n) != f.UncompressedSize64 {
		return zip.ErrFormat
	}
	return closeErr
}

func readLink(f *zip.File, name string) (string, error) {
	src, err := f.Open()
	if err != nil {
		return "", err
	}
	defer src.Close()
	data, err := io.ReadAll(io.LimitReader(src, 4097))
	if err != nil {
		return "", err
	}
	// Only leading ".." components are safe. In a/../b, a could itself
	// be a symlink, making lexical path cleaning disagree with the OS.
	target := string(data)
	if len(data) > 4096 || path.IsAbs(target) || path.Clean(target) != target ||
		!safeZipPath(path.Join(path.Dir(name), target)) {
		return "", fmt.Errorf("unsafe symlink in %q", name)
	}
	return filepath.FromSlash(target), nil
}
