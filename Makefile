# Lunch Tracker dev Makefile.
#
# Targets:
#   make test       - run all Go tests
#   make vet        - run go vet
#   make run        - run the backend locally on :5000
#   make build      - build for the host platform
#   make linux      - cross-compile to Linux amd64 (lunch-tracker.linux)
#   make ship       - print the ship commands (you still SSH in)
#   make clean      - remove build artifacts
#   make all        - vet + test + linux

GO        ?= go
BIN       := lunch-tracker
LINUX_BIN := lunch-tracker.linux
LDFLAGS   := -ldflags="-s -w" -trimpath
ADDR      ?= 127.0.0.1:5000
VPS       ?= <vps-user>@<vps-ip-or-host>
SERVICE   ?= /usr/local/bin/lunch-tracker

.PHONY: all test vet run build linux ship clean

all: vet test linux

test:
	$(GO) test ./...

vet:
	$(GO) vet ./...

run:
	LUNCH_ADDR=$(ADDR) $(GO) run ./

build:
	$(GO) build -o $(BIN) ./

linux:
	GOOS=linux GOARCH=amd64 $(GO) build $(LDFLAGS) -o $(LINUX_BIN) ./
	@file $(LINUX_BIN)

ship: linux
	@echo "Uploading and restarting..."
	scp $(LINUX_BIN) $(VPS):/tmp/$(LINUX_BIN).new
	ssh -t $(VPS) 'sudo install -m 0755 /tmp/$(LINUX_BIN).new $(SERVICE) && \
	                 sudo systemctl restart lunch-tracker.service && \
	                 sudo systemctl status lunch-tracker.service --no-pager | head -10'
	@echo "Verifying..."
	@curl -s https://<your-domain>/api/lunch/state | head -c 300; echo
	@rm -f /tmp/$(LINUX_BIN).new

clean:
	rm -f $(BIN) $(LINUX_BIN)