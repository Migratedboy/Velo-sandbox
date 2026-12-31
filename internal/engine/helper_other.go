//go:build !linux

package engine

import (
	"fmt"
	"os"
)

// RunLinuxChild exists on every platform so main can compile; it only does work on Linux.
func RunLinuxChild() int {
	fmt.Fprintln(os.Stderr, "sandbox helper is only available on Linux")
	return 126
}
