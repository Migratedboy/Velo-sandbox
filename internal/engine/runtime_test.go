package engine

import (
	"testing"
)

func TestRuntimeAvailabilityReportsBuiltins(t *testing.T) {
	want := []string{"node", "python", "bash", "ruby", "php", "go", "rust", "java"}
	got := RuntimeAvailability()
	if len(got) != len(want) {
		t.Fatalf("RuntimeAvailability() returned %d entries, want %d: %+v", len(got), len(want), got)
	}
	for i, name := range want {
		if got[i].Name != name {
			t.Errorf("entry %d name = %q, want %q", i, got[i].Name, name)
		}
		_, err := resolveRuntime(name)
		if got[i].Available != (err == nil) {
			t.Errorf("runtime %q available = %v, resolveRuntime err = %v", name, got[i].Available, err)
		}
	}
}
