# Lunch Tracker — developer shortcuts.
#
#   make test     gofmt check, go vet, Go race tests, extension tests
#   make e2e      extension + real server + phone page in Chromium, against a fake HRMS page
#                 (needs Playwright's Chromium: npx playwright install chromium)
#   make run      run the server locally (data in ./data.json, ./auth.json)
#   make build    build for this machine        -> ./lunch-tracker
#   make linux    cross-compile linux/amd64      -> ./lunch-tracker.linux
#   make dist     release artifacts in dist/: server binaries, extension zip, SHA256SUMS
#   make pair     print a pairing code for the local server
#   make clean    remove build output

GO       ?= go
PKG      := ./server/cmd/lunch-tracker
VERSION  ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
LDFLAGS  := -trimpath -ldflags="-s -w -X main.version=$(VERSION)"
ADDR     ?= 127.0.0.1:5000
EXT_VERSION := $(shell sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' extension/manifest.json)

.PHONY: all test test-go test-ext e2e run build linux dist pair clean

all: test linux

test: test-go test-ext

test-go:
	@out="$$(gofmt -l .)"; if [ -n "$$out" ]; then echo "gofmt needed:"; echo "$$out"; exit 1; fi
	$(GO) vet ./...
	$(GO) test -race ./...

test-ext:
	node --test 'extension/test/*.test.js'

e2e:
	scripts/e2e/run.sh

run:
	LUNCH_ADDR=$(ADDR) $(GO) run $(PKG)

# Overwrites files in dist/; `make clean` empties it.
dist:
	mkdir -p dist
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 $(GO) build $(LDFLAGS) -o dist/lunch-tracker-linux-amd64 $(PKG)
	CGO_ENABLED=0 GOOS=linux GOARCH=arm64 $(GO) build $(LDFLAGS) -o dist/lunch-tracker-linux-arm64 $(PKG)
	CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 $(GO) build $(LDFLAGS) -o dist/lunch-tracker-darwin-arm64 $(PKG)
	$(GO) run $(PKG) export-extension dist/lunch-tracker-extension-$(EXT_VERSION).zip
	cd dist && shasum -a 256 lunch-tracker-* > SHA256SUMS

build:
	$(GO) build $(LDFLAGS) -o lunch-tracker $(PKG)

linux:
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 $(GO) build $(LDFLAGS) -o lunch-tracker.linux $(PKG)
	@file lunch-tracker.linux

pair:
	$(GO) run $(PKG) pair

clean:
	rm -f lunch-tracker lunch-tracker.linux
	rm -rf dist
