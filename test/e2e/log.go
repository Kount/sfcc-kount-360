package e2e

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// runLog writes every step of the run to results/run-<runID>.log in addition
// to the go test output, so a failed run can be read later without -v.
type runLog struct {
	mu   sync.Mutex
	file *os.File
}

var rlog = &runLog{}

func (r *runLog) open(dir, runID string) (string, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	path := filepath.Join(dir, "run-"+runID+".log")
	f, err := os.Create(path)
	if err != nil {
		return "", err
	}
	r.file = f
	return path, nil
}

func (r *runLog) close() {
	if r.file != nil {
		_ = r.file.Close()
	}
}

func (r *runLog) write(prefix, msg string) {
	line := time.Now().UTC().Format("15:04:05.000") + " " + prefix + msg
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.file != nil {
		fmt.Fprintln(r.file, line)
	}
}

// logf logs to the test (shown with -v or on failure) and to the run log.
func logf(t testing.TB, format string, args ...any) {
	t.Helper()
	msg := fmt.Sprintf(format, args...)
	t.Log(msg)
	rlog.write("["+t.Name()+"] ", msg)
}

// say logs outside a test (TestMain).
func say(format string, args ...any) {
	msg := fmt.Sprintf(format, args...)
	fmt.Println(msg)
	rlog.write("[main] ", msg)
}

// dump writes a large value (JSON, HTML) to the run log only.
func dump(t testing.TB, title string, raw []byte) {
	var out bytes.Buffer
	if json.Indent(&out, raw, "", "  ") != nil {
		out.Reset()
		out.Write(raw)
	}
	body := out.String()
	if len(body) > 20000 {
		body = body[:20000] + "\n...(truncated)"
	}
	name := ""
	if t != nil {
		name = "[" + t.Name() + "] "
	}
	rlog.write(name, title+"\n"+strings.TrimRight(body, "\n"))
}
