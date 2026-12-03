// Package extension embeds the Chrome extension's shipped files so the
// optional server can offer it as a download on its guide page.
// Tests (test/) and this Go file are not part of the extension zip.
package extension

import (
	"archive/zip"
	"bytes"
	"embed"
	"encoding/json"
	"io/fs"
	"time"
)

//go:embed manifest.json background.js popup.html popup.js popup.css options.html options.js options.css ui.css src content icons
var Files embed.FS

// Version is the extension version from manifest.json.
func Version() string {
	b, err := Files.ReadFile("manifest.json")
	if err != nil {
		return ""
	}
	var m struct {
		Version string `json:"version"`
	}
	_ = json.Unmarshal(b, &m)
	return m.Version
}

// Zip returns the extension as a zip whose top-level folder is `root`,
// ready for chrome://extensions → Load unpacked after unzipping.
// Entries carry a fixed timestamp so the bytes are reproducible.
func Zip(root string) ([]byte, error) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	stamp := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	err := fs.WalkDir(Files, ".", func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := Files.ReadFile(path)
		if err != nil {
			return err
		}
		w, err := zw.CreateHeader(&zip.FileHeader{Name: root + "/" + path, Method: zip.Deflate, Modified: stamp})
		if err != nil {
			return err
		}
		_, err = w.Write(data)
		return err
	})
	if err != nil {
		return nil, err
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
