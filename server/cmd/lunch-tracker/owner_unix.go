//go:build unix

package main

import (
	"fmt"
	"os"
	"syscall"
)

// checkOwner refuses to let root manage auth.json in a data directory
// owned by another user (the service account). Files root writes there
// are 0600 root-owned, which the service then cannot read, silently
// breaking pairing. The fix is to run the CLI as the service user.
func checkOwner(dataDir string) error {
	if os.Geteuid() != 0 {
		return nil
	}
	fi, err := os.Stat(dataDir)
	if err != nil {
		return nil // let the real operation report it
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok || st.Uid == 0 {
		return nil
	}
	return fmt.Errorf("running as root, but %s belongs to uid %d (the service user).\n"+
		"Run this as that user instead, e.g.: sudo -u <service-user> env LUNCH_DATA_DIR=%s lunch-tracker <command>",
		dataDir, st.Uid, dataDir)
}
