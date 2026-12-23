// KubeUI packages a desktop resource viewer as one installable Go command.
package main

import (
	"context"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"syscall"
	"time"
)

//go:embed package.json ui/*.js ui/*.html ui/*.css ui/*.svg ui/*.png ui/*.icns src/*.cjs test/smoke.cjs
var desktop embed.FS

const electronVersion = "45.8.2"

// Pinned to the official Electron release checksums. Never fetch the digest
// together with an untrusted archive, including when importing an offline zip.
var digests = map[string]string{
	"darwin-arm64": "4b70082b29acbb746d1a0d4f20290ca7f988f2c07a29a2082b2b3b88bac79b1e",
	"darwin-x64":   "5f24b6b10fdc4c40ca1ff4927cc4f7f29a3743f63230a4970d10c282f5b8ab2f",
	"linux-arm64":  "95495383472fad0dd0ad369db46ec53b59ec74b47ce44efc3f67011b8b31eecc",
	"linux-x64":    "fac4e412c83c71d4fe78c098aba46486db84e76e7511bce28dfe914ee2c737a3",
	"win32-arm64":  "5d12016a128e277d8f765daccd6102ceae349f526b6f77879fb7b75fe8a55e94",
	"win32-x64":    "995589212d0daceb6e37e828dcc565765c343aba9bf2b7acbc4f912c8b1be3b3",
}

type artifact struct{ name, executable, digest string }

func platform(osName, arch string) (artifact, error) {
	executable := "electron"
	switch osName {
	case "darwin":
		executable = "Electron.app/Contents/MacOS/Electron"
	case "windows":
		osName, executable = "win32", "electron.exe"
	case "linux":
	default:
		return artifact{}, fmt.Errorf("不支持的操作系统 %s", osName)
	}
	if arch == "amd64" {
		arch = "x64"
	} else if arch != "arm64" {
		return artifact{}, fmt.Errorf("不支持的处理器 %s", arch)
	}
	key := osName + "-" + arch
	return artifact{"electron-v" + electronVersion + "-" + key, executable, digests[key]}, nil
}

func importArchive(source, dest, digest string) error {
	in, err := os.Open(source)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dest, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	hash := sha256.New()
	_, err = io.Copy(io.MultiWriter(hash, out), io.LimitReader(in, (512<<20)+1))
	closeErr := out.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if hex.EncodeToString(hash.Sum(nil)) != digest {
		return errors.New("离线 Electron 压缩包校验失败，请核对版本及平台")
	}
	return nil
}

func usable(path string) bool {
	stat, err := os.Lstat(path)
	return err == nil && stat.Mode().IsRegular() && stat.Size() > 0 && (runtime.GOOS == "windows" || stat.Mode()&0100 != 0)
}

// An interrupted download or an incomplete extraction must not become the
// next launch's runtime. Publish the completed tree with one directory rename.
func ensureRuntime(ctx context.Context, cache string, a artifact) (string, error) {
	root := filepath.Join(cache, a.name)
	exe := filepath.Join(root, a.executable)
	if usable(exe) {
		return exe, nil
	}
	stage, err := os.MkdirTemp(cache, "install-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(stage)
	zipPath := filepath.Join(stage, "runtime.zip")
	if source := os.Getenv("KUBEUI_ELECTRON_ZIP"); source != "" {
		err = importArchive(source, zipPath, a.digest)
	} else {
		fmt.Fprintln(os.Stderr, "首次启动，正在从 GitHub 下载并校验 "+a.name+".zip …")
		url := "https://github.com/electron/electron/releases/download/v" + electronVersion + "/" + a.name + ".zip"
		err = downloadRuntime(ctx, url, a.digest, zipPath)
	}
	if err != nil {
		return "", fmt.Errorf("%w。也可通过 KUBEUI_ELECTRON_ZIP 指定官方原始压缩包 %s.zip", err, a.name)
	}
	unpack := filepath.Join(stage, "dist")
	if err := os.Mkdir(unpack, 0700); err != nil {
		return "", err
	}
	if err := extractZip(zipPath, unpack); err != nil {
		return "", fmt.Errorf("解压 Electron 失败 %w", err)
	}
	if !usable(filepath.Join(unpack, a.executable)) {
		return "", errors.New("Electron 压缩包中没有找到可运行的程序")
	}
	if err := os.Rename(unpack, root); err != nil && !usable(exe) {
		return "", fmt.Errorf("无法写入运行时目录 %s，请检查缓存。%w", root, err)
	}
	return exe, nil
}

func writeDesktop(dir string) error {
	return fs.WalkDir(desktop, ".", func(name string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		target := filepath.Join(dir, filepath.FromSlash(name))
		if entry.IsDir() {
			return os.MkdirAll(target, 0700)
		}
		data, err := desktop.ReadFile(name)
		if err != nil {
			return err
		}
		return os.WriteFile(target, data, 0600)
	})
}

type appMetadata struct {
	ProductName string
	Version     string
}

// macOS reads the menu bar title and About panel from the launching bundle.
// Clone the verified runtime using APFS copy-on-write to keep the cache intact.
func macBundle(dir, exe string, meta appMetadata) (string, error) {
	source := filepath.Dir(filepath.Dir(filepath.Dir(exe)))
	bundle := filepath.Join(dir, "KubeUI.app")
	if err := exec.Command("/bin/cp", "-cR", source, bundle).Run(); err != nil {
		return "", err
	}
	contents := filepath.Join(bundle, "Contents")
	icon, err := desktop.ReadFile("ui/app-icon.icns")
	if err != nil {
		return "", err
	}
	if err := os.WriteFile(filepath.Join(contents, "Resources", "KubeUI.icns"), icon, 0600); err != nil {
		return "", fmt.Errorf("写入应用图标失败 %w", err)
	}
	plist := filepath.Join(contents, "Info.plist")
	for key, value := range map[string]string{
		"CFBundleIdentifier":         "com.github.WRAllen.kubeui",
		"CFBundleIconFile":           "KubeUI.icns",
		"CFBundleName":               meta.ProductName,
		"CFBundleDisplayName":        meta.ProductName,
		"CFBundleShortVersionString": meta.Version,
		"CFBundleVersion":            meta.Version,
	} {
		if err := exec.Command("/usr/bin/plutil", "-replace", key, "-string", value, plist).Run(); err != nil {
			return "", fmt.Errorf("设置 %s 失败 %w", key, err)
		}
	}
	return filepath.Join(contents, "MacOS", filepath.Base(exe)), nil
}

func run(args []string) error {
	data, err := desktop.ReadFile("package.json")
	if err != nil {
		return err
	}
	var meta appMetadata
	if err := json.Unmarshal(data, &meta); err != nil {
		return err
	}
	switch {
	case len(args) == 1 && (args[0] == "-v" || args[0] == "--version"):
		fmt.Println(meta.Version)
		return nil
	case len(args) == 1 && (args[0] == "-h" || args[0] == "--help"):
		fmt.Println("KubeUI · 只读 Kubernetes 查看器\n\n  kubeui            使用当前终端配置启动\n  kubeui --demo     使用模拟数据体验\n  kubeui --version  查看版本")
		return nil
	case len(args) == 0, len(args) == 1 && args[0] == "--demo", len(args) == 2 && args[0] == "--demo" && args[1] == "--smoke":
	default:
		return errors.New("未知选项，请运行 kubeui --help")
	}

	a, err := platform(runtime.GOOS, runtime.GOARCH)
	if err != nil {
		return err
	}
	base, err := os.UserCacheDir()
	if err != nil {
		return err
	}
	cache := filepath.Join(base, "kubeui")
	if err := os.MkdirAll(cache, 0700); err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	exe, err := ensureRuntime(ctx, cache, a)
	if err != nil {
		return err
	}
	dir, err := os.MkdirTemp(cache, "app-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	if err = writeDesktop(dir); err != nil {
		return err
	}
	if runtime.GOOS == "darwin" {
		exe, err = macBundle(dir, exe, meta)
		if err != nil {
			return fmt.Errorf("创建 KubeUI.app 失败 %w", err)
		}
	}

	// Preserve the invoking terminal's cwd, PATH and KUBECONFIG.
	cmd := exec.CommandContext(ctx, exe, append([]string{dir}, args...)...)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	os.Unsetenv("ELECTRON_RUN_AS_NODE")
	cmd.WaitDelay = 4 * time.Second
	cmd.Cancel = func() error {
		if runtime.GOOS == "windows" {
			return cmd.Process.Kill()
		}
		return cmd.Process.Signal(syscall.SIGTERM)
	}
	err = cmd.Run()
	if ctx.Err() != nil {
		return nil
	}
	return err
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "KubeUI:", err)
		os.Exit(1)
	}
}
