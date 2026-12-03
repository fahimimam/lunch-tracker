// Command lunch-tracker is the optional, self-hosted Lunch Tracker
// server. One owner per deployment.
//
//	lunch-tracker [serve]        run the HTTP server (default)
//	lunch-tracker pair [-name N] print a one-time pairing code for a new device
//	lunch-tracker devices        list paired devices
//	lunch-tracker revoke <id>    unpair a device
//	lunch-tracker export-extension <file.zip>  write the bundled Chrome extension
//	lunch-tracker version
//
// Configuration is environment-only:
//
//	LUNCH_ADDR              listen address           (default 127.0.0.1:5000)
//	LUNCH_TZ                IANA timezone            (default from contract/policy.json)
//	LUNCH_DATA_DIR          dir for data.json/auth.json (default .)
//	LUNCH_BASE_PATH         URL prefix for app routes (default /api/lunch; "/" for root)
//	LUNCH_ALLOWED_ORIGINS   comma-separated CORS allow-list
//	                        (default chrome-extension://*,http://localhost,http://127.0.0.1)
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"text/tabwriter"
	"time"
	_ "time/tzdata" // timezone database built in: works on minimal images without /usr/share/zoneinfo

	"github.com/fahimimam/lunch-tracker/contract"
	"github.com/fahimimam/lunch-tracker/extension"
	"github.com/fahimimam/lunch-tracker/server/internal/auth"
	"github.com/fahimimam/lunch-tracker/server/internal/httpapi"
	"github.com/fahimimam/lunch-tracker/server/internal/store"
)

// version is set at build time: -ldflags "-X main.version=v1.2.3".
var version = "dev"

const (
	defaultAddr    = "127.0.0.1:5000"
	defaultOrigins = "chrome-extension://*,http://localhost,http://127.0.0.1"
)

func main() {
	log.SetFlags(log.LstdFlags | log.Lmsgprefix)
	log.SetPrefix("lunch-tracker: ")

	time.Local = resolveTZ()
	dataDir := env("LUNCH_DATA_DIR", ".")

	cmd, args := "serve", os.Args[1:]
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		cmd, args = args[0], args[1:]
	}

	var err error
	switch cmd {
	case "pair", "devices", "revoke":
		if err := checkOwner(dataDir); err != nil {
			log.Fatal(err)
		}
	}
	switch cmd {
	case "serve":
		err = serve(dataDir)
	case "pair":
		err = pair(dataDir, args)
	case "devices":
		err = devices(dataDir)
	case "revoke":
		err = revoke(dataDir, args)
	case "export-extension":
		err = exportExtension(args)
	case "version":
		fmt.Println(version)
	default:
		fmt.Fprintf(os.Stderr, "unknown command %q (want serve, pair, devices, revoke, export-extension, version)\n", cmd)
		os.Exit(2)
	}
	if err != nil {
		log.Fatal(err)
	}
}

func serve(dataDir string) error {
	st, err := store.Open(filepath.Join(dataDir, "data.json"), time.Now)
	if err != nil {
		return fmt.Errorf("open store: %w", err)
	}
	au, err := auth.Open(filepath.Join(dataDir, "auth.json"), time.Now)
	if err != nil {
		return fmt.Errorf("open auth: %w", err)
	}
	base, err := httpapi.CleanBasePath(env("LUNCH_BASE_PATH", httpapi.DefaultBasePath))
	if err != nil {
		return err
	}
	handler := httpapi.New(httpapi.Config{
		Store:          st,
		Auth:           au,
		Now:            time.Now,
		AllowedOrigins: splitList(env("LUNCH_ALLOWED_ORIGINS", defaultOrigins)),
		Version:        version,
		BasePath:       base,
	})

	addr := env("LUNCH_ADDR", defaultAddr)
	srv := &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	log.Printf("%s listening on %s (base=%q, tz=%s, data=%s, records=%d)",
		version, addr, base, time.Local, dataDir, st.Len())
	if os.Getenv("LUNCH_LEGACY_API") != "" {
		log.Printf("note: LUNCH_LEGACY_API is no longer supported and is ignored; clients use %s/v1", base)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	errc := make(chan error, 1)
	go func() { errc <- srv.ListenAndServe() }()
	select {
	case err := <-errc:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return srv.Shutdown(shutdownCtx)
	}
}

func pair(dataDir string, args []string) error {
	fs := flag.NewFlagSet("pair", flag.ExitOnError)
	_ = fs.Parse(args)
	au, err := auth.Open(filepath.Join(dataDir, "auth.json"), time.Now)
	if err != nil {
		return err
	}
	code, err := au.NewPairingCode()
	if err != nil {
		return err
	}
	fmt.Printf("Pairing code: %s\nValid for %s, single use.\n"+
		"  Chrome extension: Options -> Phone access -> server URL + this code\n"+
		"  Phone: open <server>%s/widget and enter it\n",
		code, auth.CodeTTL, env("LUNCH_BASE_PATH", httpapi.DefaultBasePath))
	return nil
}

func devices(dataDir string) error {
	au, err := auth.Open(filepath.Join(dataDir, "auth.json"), time.Now)
	if err != nil {
		return err
	}
	list, err := au.Devices()
	if err != nil {
		return err
	}
	if len(list) == 0 {
		fmt.Println("No paired devices. Run `lunch-tracker pair` to add one.")
		return nil
	}
	tw := tabwriter.NewWriter(os.Stdout, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "ID\tNAME\tPAIRED")
	for _, d := range list {
		fmt.Fprintf(tw, "%s\t%s\t%s\n", d.ID, d.Name, time.Unix(d.CreatedAt, 0).Format("2006-01-02 15:04"))
	}
	return tw.Flush()
}

func revoke(dataDir string, args []string) error {
	if len(args) != 1 {
		return errors.New("usage: lunch-tracker revoke <device-id>")
	}
	au, err := auth.Open(filepath.Join(dataDir, "auth.json"), time.Now)
	if err != nil {
		return err
	}
	if err := au.Revoke(args[0]); err != nil {
		return err
	}
	fmt.Printf("Revoked %s\n", args[0])
	return nil
}

// exportExtension writes the same zip the guide page offers for download.
func exportExtension(args []string) error {
	if len(args) != 1 {
		return errors.New("usage: lunch-tracker export-extension <file.zip>")
	}
	b, err := extension.Zip("lunch-tracker")
	if err != nil {
		return err
	}
	if err := os.WriteFile(args[0], b, 0o644); err != nil {
		return err
	}
	fmt.Printf("Wrote %s (extension v%s, %d bytes)\n", args[0], extension.Version(), len(b))
	return nil
}

// resolveTZ pins time.Local so "today" and the weekday match the user's
// office, not the VPS clock (often UTC). Must run before anything else.
func resolveTZ() *time.Location {
	name := env("LUNCH_TZ", contract.Load().DefaultTimezone)
	loc, err := time.LoadLocation(name)
	if err != nil {
		log.Printf("timezone %q unavailable (%v); using UTC — dates may roll over at the wrong time", name, err)
		return time.UTC
	}
	return loc
}

func env(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func splitList(s string) []string {
	var out []string
	for _, p := range strings.Split(s, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}
