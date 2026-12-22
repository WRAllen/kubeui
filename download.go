package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

func downloadRuntime(ctx context.Context, url, sha256hex, dest string) error {
	return fetchRuntime(ctx, url, sha256hex, dest, http.DefaultTransport, 512<<20)
}

func fetchRuntime(ctx context.Context, url, sha256hex, dest string, transport http.RoundTripper, limit int64) (err error) {
	want, err := hex.DecodeString(sha256hex)
	if err != nil || len(want) != sha256.Size {
		return errors.New("Electron 运行时校验值无效")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil || req.URL.Scheme != "https" || req.URL.User != nil || req.URL.Host != "github.com" ||
		!strings.HasPrefix(req.URL.Path, "/electron/electron/releases/download/") {
		return errors.New("Electron 运行时下载地址无效")
	}
	file, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return errors.New("无法新建运行时下载文件，请检查缓存目录")
	}
	defer func() {
		if file.Close() != nil && err == nil {
			err = errors.New("运行时文件写入失败，请检查可用磁盘空间")
		}
		if err != nil {
			os.Remove(dest)
		}
	}()

	client := &http.Client{
		Transport: transport,
		Timeout:   10 * time.Minute,
		CheckRedirect: func(next *http.Request, via []*http.Request) error {
			if next.URL.Scheme != "https" || next.URL.User != nil || len(via) >= 10 {
				return http.ErrUseLastResponse
			}
			return nil
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		// A transport error can contain GitHub's signed redirect URL.
		if errors.Is(err, context.Canceled) {
			return errors.New("运行时下载已取消")
		}
		return errors.New("无法下载 Electron 运行时，请检查网络和代理设置")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("Electron 运行时下载失败（HTTP %d）", resp.StatusCode)
	}
	tooLarge := errors.New("Electron 运行时文件超出大小限制")
	if resp.ContentLength > limit {
		return tooLarge
	}
	hash := sha256.New()
	n, err := io.Copy(io.MultiWriter(file, hash), io.LimitReader(resp.Body, limit+1))
	if n > limit {
		return tooLarge
	}
	if err != nil || (resp.ContentLength >= 0 && n != resp.ContentLength) {
		return errors.New("运行时下载未完成，请检查网络和可用磁盘空间")
	}
	if !bytes.Equal(hash.Sum(nil), want) {
		return errors.New("Electron 运行时 SHA-256 校验失败，已拒绝安装")
	}
	return nil
}
