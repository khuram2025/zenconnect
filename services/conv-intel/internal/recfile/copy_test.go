package recfile

import (
	"os"
	"testing"
)

// This package is a copy of the recordings service's: the two services build on their own.
func TestSameAsTheRecordingsService(t *testing.T) {
	for _, name := range []string{"recfile.go", "recfile_test.go", "testdata/vector.json"} {
		theirs, err := os.ReadFile("../../../recordings/internal/recfile/" + name)
		if err != nil {
			t.Skip("the recordings service is not next to this one")
		}
		if ours, _ := os.ReadFile(name); string(ours) != string(theirs) {
			t.Errorf("%s differs from services/recordings/internal/recfile: copy it over", name)
		}
	}
}
