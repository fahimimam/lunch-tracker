package extension

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"io/fs"
	"path"
	"regexp"
	"strings"
	"testing"
)

// Every file the manifest, HTML pages or JS imports reference must be in
// the embedded set, or the downloadable zip would be a broken extension.
func TestEmbeddedExtensionIsComplete(t *testing.T) {
	var m struct {
		Background struct {
			ServiceWorker string `json:"service_worker"`
		} `json:"background"`
		Action struct {
			Popup string            `json:"default_popup"`
			Icon  map[string]string `json:"default_icon"`
		} `json:"action"`
		Options struct {
			Page string `json:"page"`
		} `json:"options_ui"`
		Icons          map[string]string `json:"icons"`
		ContentScripts []struct {
			JS []string `json:"js"`
		} `json:"content_scripts"`
	}
	b, err := Files.ReadFile("manifest.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	refs := []string{m.Background.ServiceWorker, m.Action.Popup, m.Options.Page}
	for _, v := range m.Icons {
		refs = append(refs, v)
	}
	for _, v := range m.Action.Icon {
		refs = append(refs, v)
	}
	for _, cs := range m.ContentScripts {
		refs = append(refs, cs.JS...)
	}
	htmlRef := regexp.MustCompile(`(?:src|href)="([^":#]+\.(?:js|css))"`)
	jsImport := regexp.MustCompile(`from '(\.[^']+)'`)
	_ = fs.WalkDir(Files, ".", func(p string, d fs.DirEntry, _ error) error {
		if d.IsDir() {
			return nil
		}
		data, _ := Files.ReadFile(p)
		switch {
		case strings.HasSuffix(p, ".html"):
			for _, mm := range htmlRef.FindAllStringSubmatch(string(data), -1) {
				refs = append(refs, path.Join(path.Dir(p), mm[1]))
			}
		case strings.HasSuffix(p, ".js"):
			for _, mm := range jsImport.FindAllStringSubmatch(string(data), -1) {
				refs = append(refs, path.Join(path.Dir(p), mm[1]))
			}
		}
		return nil
	})
	for _, r := range refs {
		if _, err := fs.Stat(Files, r); err != nil {
			t.Errorf("referenced but not embedded: %s", r)
		}
	}
	if len(refs) < 15 {
		t.Errorf("only %d references found; the parser is probably broken", len(refs))
	}
}

func TestZip(t *testing.T) {
	if Version() == "" {
		t.Fatal("no version in manifest.json")
	}
	z, err := Zip("lunch-tracker")
	if err != nil {
		t.Fatal(err)
	}
	r, err := zip.NewReader(bytes.NewReader(z), int64(len(z)))
	if err != nil {
		t.Fatal(err)
	}
	names := map[string]bool{}
	for _, f := range r.File {
		names[f.Name] = true
		if strings.Contains(f.Name, "/test/") || strings.HasSuffix(f.Name, ".go") {
			t.Errorf("zip must not ship %s", f.Name)
		}
	}
	for _, want := range []string{"lunch-tracker/manifest.json", "lunch-tracker/background.js", "lunch-tracker/src/state.js", "lunch-tracker/content/hrms.js", "lunch-tracker/icons/icon-128.png"} {
		if !names[want] {
			t.Errorf("zip is missing %s", want)
		}
	}
	z2, _ := Zip("lunch-tracker")
	if !bytes.Equal(z, z2) {
		t.Error("zip is not reproducible")
	}
}
