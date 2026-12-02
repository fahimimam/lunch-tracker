# Lunch Tracker — developer shortcuts.
#
#   make test     Go (vet + race tests) and extension tests
#   make e2e      load the extension in Chromium for Testing against a fake HRMS page
#                 (needs Playwright's cached Chromium: npx playwright install chromium)
#   make run      run the server locally (legacy routes on, data in ./data.json)
#   make build    build for this machine        -> ./lunch-tracker
#   make linux    cross-compile linux/amd64      -> ./lunch-tracker.linux
#   make pair     print a pairing code for the local server
#   make clean    remove build output

GO       ?= go
PKG      := ./server/cmd/lunch-tracker
VERSION  ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
LDFLAGS  := -trimpath -ldflags="-s -w -X main.version=$(VERSION)"
ADDR     ?= 127.0.0.1:5000

.PHONY: all test test-go test-ext e2e run build linux pair clean

all: test linux

test: test-go test-ext

test-go:
	$(GO) vet ./...
	$(GO) test -race ./...

test-ext:
	node --test extension/test/

e2e:
	scripts/e2e/run.sh

run:
	LUNCH_ADDR=$(ADDR) LUNCH_LEGACY_API=1 $(GO) run $(PKG)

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
