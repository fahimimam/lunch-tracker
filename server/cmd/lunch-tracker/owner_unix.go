//go:build unix

package main

import (
	"fmt"
	"os"
	"syscall"
)

// checkOwner stops root from writing auth.json into a data directory owned
// by the service user. The file is mode 0600, so a root-owned copy would be
// unreadable to the service and pairing would quietly stop working.
func checkOwner(dataDir string) error {
	if os.Geteuid() != 0 {
		return nil
	}
	fi, err := os.Stat(dataDir)
	if err != nil {
		return nil // the command itself will report the problem
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok || st.Uid == 0 {
		return nil
	}
	return fmt.Errorf("running as root, but %s belongs to uid %d (the service user).\n"+
		"Run this as that user instead, e.g.: sudo -u <service-user> env LUNCH_DATA_DIR=%s lunch-tracker <command>",
		dataDir, st.Uid, dataDir)
}
